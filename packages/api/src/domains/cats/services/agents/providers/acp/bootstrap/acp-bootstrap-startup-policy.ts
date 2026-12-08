import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { z } from 'zod';
import { isSupportedStandaloneDshVersion } from '../../../../../../../config/native-accounts/dsh-installation.js';
import { verifyDshDesktopStartupPatch } from '../../../../../../../routes/dsh-check-launch.js';
import { resolveCliCommandOrBare } from '../../../../../../../utils/cli-resolve.js';
import { resolveWindowsSpawnPlan } from '../../../../../../../utils/cli-spawn-win.js';
import { dshDesktopL0Compatibility } from '../../../../../../../utils/dsh-desktop-launch.js';
import { verifyDshSecretPatch } from '../../dsh-secret-patch.js';

const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
type DesktopIsolation = `dsh-desktop-${string}`;
type StandaloneIsolation = `dsh-${string}`;
const desktopNativeFiles = [
  'resources/app.asar.unpacked/dsh/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
  'resources/app.asar.unpacked/dsh/node_modules/node-addon-require-builtin-win32-x64-msvc/prebuilt/win32-x64-msvc-napi-v9.node',
];
// The native process loads the exact L0 module shipped by official.agent-dsh.
const DSH_L0_SERIES_SHA256 = 'ef36907a01a7043354cdd016f7262b6a9c818ff4bb22747af7306944dfa2b656';
const desktopL0Patch = z.tuple([
  z
    .object({
      insert: z.tuple([
        z
          .object({
            id: z.literal('clowder-l0-series'),
            name: z.string(),
            config: z.object({ marker: z.string(), body: z.string() }).strict(),
          })
          .strict(),
      ]),
    })
    .strict(),
]);
const desktopL0WithTurnPatch = z.tuple([
  desktopL0Patch.items[0],
  z.strictObject({
    insert: z.tuple([z.strictObject({ id: z.literal('cat-cafe-secret-content'), name: z.string() })]),
  }),
  z.strictObject({ id: z.literal('acp'), disabled: z.literal(true) }),
  z.strictObject({
    insert: z.tuple([
      z.strictObject({
        id: z.literal('clowder-dsh-turn'),
        name: z.string(),
        inject: z.tuple([z.literal('acpAppStartup'), z.literal('catCafeSecretContent'), z.literal('credentials')]),
        config: z.strictObject({ nativeScope: z.string(), provider: z.string().min(1), model: z.string().min(1) }),
      }),
    ]),
  }),
]);

const desktopAcpProfile = z
  .object({
    name: z.literal('dsh-profile-acp'),
    private: z.literal(true),
    dependencies: z.object({}).strict(),
    dsh: z
      .object({
        profile: z
          .object({ bundles: z.tuple([z.literal('@deepseek-ai/dsh-base'), z.literal('@deepseek-ai/dsh-acp-app')]) })
          .strict(),
      })
      .strict(),
  })
  .strict();

function isDirectFile(path: string): boolean {
  return lstatSync(path).isFile() && realpathSync(path).toLowerCase() === resolve(path).toLowerCase();
}

function hasDirectPathOrIsAbsent(path: string, directory: boolean): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return (
    !stat ||
    ((directory ? stat.isDirectory() : stat.isFile()) && realpathSync(path).toLowerCase() === path.toLowerCase())
  );
}

function noOpPatch(path: string): boolean {
  if (!existsSync(path)) return true;
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  // A deliberately small syntax whitelist; never evaluate DSH's !!js dialect.
  if (text.length > 65536) return false;
  const tokens = text.split(/\r?\n/).filter((line) => !/^\s*(?:#.*)?$/.test(line));
  return tokens.length === 0 || (tokens.length === 1 && /^\s*\[\s*\]\s*(?:#.*)?$/.test(tokens[0] ?? ''));
}

function verifyDshDesktopL0Patch(
  path: string,
  explicitRoot: string,
  startup: { patch: string; nativeScope: string; home: string },
): boolean {
  const token = /^dsh-identity-([a-f0-9-]{36})\.patch\.json$/.exec(basename(path))?.[1];
  if (!token || dirname(dirname(resolve(path))).toLowerCase() !== resolve(explicitRoot).toLowerCase()) return false;
  const asset = join(dirname(path), `dsh-l0-${token}.mjs`);
  if (
    ![path, asset].every((file) => {
      const stat = lstatSync(file);
      return stat.isFile() && stat.nlink === 1 && realpathSync(file).toLowerCase() === resolve(file).toLowerCase();
    })
  )
    return false;
  const overlay = z.union([desktopL0Patch, desktopL0WithTurnPatch]).safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!overlay.success) return false;
  if (overlay.data.length === 4) {
    const secret = overlay.data[1].insert[0];
    const turn = overlay.data[3].insert[0];
    if (
      secret.name !== pathToFileURL(secretRuntimeScript('secret-dsh-plugin.mjs')).href ||
      turn.name !== pathToFileURL(secretRuntimeScript('dsh-turn-bridge.mjs')).href ||
      turn.config.nativeScope !== dirname(startup.nativeScope) ||
      !verifyDshDesktopStartupPatch(startup.patch, startup.nativeScope, startup.home, turn.config)
    )
      return false;
  }
  const [module] = overlay.data[0].insert;
  return (
    module.name === pathToFileURL(asset).href &&
    module.config.marker === `<!-- clowder-l0:${createHash('sha256').update(module.config.body).digest('hex')} -->` &&
    hash(asset) === DSH_L0_SERIES_SHA256
  );
}

function auditedDshDesktop(
  command: string,
  args: string[],
  variable: (name: string) => string | undefined,
  env: NodeJS.ProcessEnv,
  explicitRoot: string,
): DesktopIsolation | undefined {
  if (basename(command).toLowerCase() !== 'deepseek harness.exe' || !isAbsolute(command)) return undefined;
  const install = dirname(command);
  const shim = join(install, 'resources/runtime/cli/bin/dsh.cmd');
  const compatibility = dshDesktopL0Compatibility(shim, ['--profile', 'acp']);
  if (!compatibility?.supported || !compatibility.desktopVersion) return undefined;
  const scope = join(install, 'resources/app.asar/dsh/node_modules/@deepseek-ai');
  const entry = join(scope, 'dsh-desktop-host/lib/cli.js');
  const [flag, script, profileFlag, profileName, ...overlays] = args;
  const home = variable('DSH_HOME')?.trim();
  const volume = win32.parse(resolve(explicitRoot)).root.toLowerCase();
  if (
    !home ||
    !isAbsolute(home) ||
    win32.parse(resolve(home)).root.toLowerCase() !== volume ||
    win32.parse(resolve(install)).root.toLowerCase() !== volume ||
    !existsSync(home) ||
    realpathSync(home).toLowerCase() !== resolve(home).toLowerCase() ||
    flag !== '--expose-internals' ||
    !script ||
    resolve(script).toLowerCase() !== entry.toLowerCase() ||
    profileFlag !== '--profile' ||
    profileName !== 'acp' ||
    (variable('ELECTRON_RUN_AS_NODE') && variable('ELECTRON_RUN_AS_NODE') !== '1') ||
    Object.entries(env).some(
      ([name, value]) => value && /^(?:DSH_(?!HOME$|TELEMETRY_DISABLED$)|ELECTRON_(?!RUN_AS_NODE$))/i.test(name),
    )
  )
    return undefined;
  const profile = join(home, 'profiles', 'acp');
  if (
    [home, profile].some((directory) => !noOpPatch(join(directory, 'cordis.patch.yml'))) ||
    existsSync(join(home, '.env')) ||
    existsSync(join(profile, 'node_modules')) ||
    (existsSync(profile) && realpathSync(profile).toLowerCase() !== resolve(profile).toLowerCase())
  )
    return undefined;
  const manifestPath = join(profile, 'package.json');
  if (
    existsSync(manifestPath) &&
    (!lstatSync(manifestPath).isFile() ||
      !desktopAcpProfile.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8'))).success)
  )
    return undefined;
  if (overlays.length % 2 !== 0 || overlays.length > 4) return undefined;
  if (overlays.length) {
    const [patchFlag, patch, extraFlag, extraPatch] = overlays;
    if (patchFlag !== '--patch' || !patch || !verifyDshDesktopStartupPatch(patch, scope, home)) return undefined;
    if (
      overlays.length === 4 &&
      (extraFlag !== '--patch' ||
        !extraPatch ||
        !isAbsolute(extraPatch) ||
        win32.parse(resolve(extraPatch)).root.toLowerCase() !== volume ||
        (!verifyDshSecretPatch(extraPatch) &&
          !verifyDshDesktopL0Patch(extraPatch, explicitRoot, { patch, nativeScope: scope, home })))
    )
      return undefined;
  }
  return desktopNativeFiles.every((file) => {
    const path = join(install, file);
    return lstatSync(path).isFile() && realpathSync(path).toLowerCase() === path.toLowerCase();
  })
    ? `dsh-desktop-${compatibility.desktopVersion}`
    : undefined;
}

/** A shared volume can contain attacker-written ancestor config. Admit only audited bootstraps. */
export function auditedWindowsAcpStartup(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  explicitDshRoot?: string,
): StandaloneIsolation | DesktopIsolation | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const variable = (name: string): string | undefined => {
      const matches = Object.entries(env).filter(([key]) => key.toUpperCase() === name);
      if (matches.length > 1) throw new Error('Ambiguous Windows environment');
      return matches[0]?.[1];
    };
    if (variable('NODE_OPTIONS') || variable('NODE_PATH')) return undefined;
    const plan = resolveWindowsSpawnPlan(resolveCliCommandOrBare(command), args);
    if (explicitDshRoot && !plan.shell && basename(plan.command).toLowerCase() === 'deepseek harness.exe')
      return auditedDshDesktop(plan.command, plan.args, variable, env, explicitDshRoot);
    if (plan.shell || !/^node(?:\.exe)?$/i.test(basename(plan.command))) return undefined;
    const [entry, ...rest] = plan.args;
    if (!entry || !isAbsolute(entry)) return undefined;
    const managedPatch =
      rest.length === 4 && rest[2] === '--patch' && typeof rest[3] === 'string' && verifyDshSecretPatch(rest[3]);
    if ((rest.length !== 2 && !managedPatch) || rest[0] !== '--profile' || rest[1] !== 'acp') return undefined;
    const packageRoot = dirname(dirname(entry));
    const scope = dirname(packageRoot);
    const manifestPath = join(packageRoot, 'package.json');
    if (
      !/[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.test(entry) ||
      !isDirectFile(entry) ||
      !isDirectFile(manifestPath)
    )
      return undefined;
    const manifest = z
      .object({ name: z.literal('@deepseek-ai/dsh'), version: z.string() })
      .parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    if (!isSupportedStandaloneDshVersion(manifest.version)) return undefined;
    const require = createRequire(entry);
    for (const name of ['dsh-app-boot', 'dsh-acp', 'dsh-base', 'dsh-acp-app']) {
      const modulePath = require.resolve(`@deepseek-ai/${name}`);
      const roots = [join(scope, name), join(packageRoot, 'node_modules', '@deepseek-ai', name)];
      const root = roots.find((path) => modulePath.toLowerCase().startsWith(`${path.toLowerCase()}${sep}`));
      if (!root || !isDirectFile(modulePath)) return undefined;
      if (name === 'dsh-base' || name === 'dsh-acp-app') {
        if (!isDirectFile(join(root, 'package.json')) || !isDirectFile(join(root, 'cordis.patch.yml')))
          return undefined;
      }
    }
    const isolation = `dsh-${manifest.version}` as const;
    const configuredHome = variable('DSH_HOME')?.trim();
    // Relative/tilde homes would resolve differently in the isolated child cwd.
    if (configuredHome && !isAbsolute(configuredHome)) return undefined;
    const userProfile = variable('USERPROFILE');
    if (!configuredHome && userProfile && resolve(userProfile).toLowerCase() !== homedir().toLowerCase())
      return undefined;
    const home = resolve(configuredHome || join(homedir(), '.dsh'));
    // The CLI may initialize a missing home, so check the first directory it can write through.
    for (let ancestor = home; ; ancestor = dirname(ancestor)) {
      const info = lstatSync(ancestor, { throwIfNoEntry: false });
      if (info) {
        if (!info.isDirectory() || realpathSync(ancestor).toLowerCase() !== ancestor.toLowerCase()) return undefined;
        break;
      }
      if (dirname(ancestor) === ancestor) return undefined;
    }
    const profiles = join(home, 'profiles');
    const profile = join(profiles, 'acp');
    if (![home, profiles, profile].every((path) => hasDirectPathOrIsAbsent(path, true))) return undefined;
    if (lstatSync(join(profile, 'node_modules'), { throwIfNoEntry: false })) return undefined;
    if (!hasDirectPathOrIsAbsent(join(profile, 'cordis.yml'), false)) return undefined;
    if (
      ![home, profile].every((path) => {
        const patch = join(path, 'cordis.patch.yml');
        return hasDirectPathOrIsAbsent(patch, false) && noOpPatch(patch);
      })
    )
      return undefined;
    const profileManifest = join(profile, 'package.json');
    if (!hasDirectPathOrIsAbsent(profileManifest, false)) return undefined;
    if (!existsSync(profileManifest)) {
      return !existsSync(profile) || readdirSync(profile).length === 0 ? isolation : undefined;
    }
    const config: unknown = JSON.parse(readFileSync(profileManifest, 'utf8'));
    const expected = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'];
    if (
      !config ||
      typeof config !== 'object' ||
      !('dsh' in config) ||
      !config.dsh ||
      typeof config.dsh !== 'object' ||
      !('profile' in config.dsh) ||
      !config.dsh.profile ||
      typeof config.dsh.profile !== 'object' ||
      !('bundles' in config.dsh.profile) ||
      JSON.stringify(config.dsh.profile.bundles) !== JSON.stringify(expected)
    )
      return undefined;
    return isolation;
  } catch {
    return undefined;
  }
}
