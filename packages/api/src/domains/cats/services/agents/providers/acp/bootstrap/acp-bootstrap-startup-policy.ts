import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { z } from 'zod';
import { verifyDshDesktopStartupPatch } from '../../../../../../../routes/dsh-check-launch.js';
import { resolveCliCommandOrBare } from '../../../../../../../utils/cli-resolve.js';
import { resolveWindowsSpawnPlan } from '../../../../../../../utils/cli-spawn-win.js';
import { verifyDshSecretPatch } from '../../dsh-secret-patch.js';

const DSH_HASHES = {
  entry: '1a03dee18683483ff6a1b27b2a1e650230da6bcca9a0f55f7d81b3308c3f307f',
  '@deepseek-ai/dsh-app-boot': '234db45e1b3f8c683b5bc1f551948b2a2ec52a6468c7b6937725a23f1c0e0d96',
  '@deepseek-ai/dsh-acp': 'c08ed51ebe53b7b45ca8f475630afc0271bf4ccb8b53f13b456fe2b4568a61b3',
} as const;
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const DESKTOP_RC5 = 'dsh-desktop-0.2.2-rc.5';
const DESKTOP_RC5_FILES = {
  'DeepSeek Harness.exe': '96062a66a78baa8a4e8ddbf16f21057f9719043c37c8de8c05d04fa062d3029a',
  'resources/app.asar': '5ec8acd9e72b93b6680c953c1be44a729fd3a5170e472e8025690a1713d20f69',
  'resources/app.asar.unpacked/dsh/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node':
    '667813a5e3c534472102bd24fda05fce9416565eaf1c49d112b45a81ce76826b',
  'resources/app.asar.unpacked/dsh/node_modules/node-addon-require-builtin-win32-x64-msvc/prebuilt/win32-x64-msvc-napi-v9.node':
    '4da538ba89f15c2a58b7337b32eb6b8252266624d3c1f51989b1d5e7bdaa4bf4',
} as const;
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

function desktopFileHash(path: string) {
  if (!lstatSync(path).isFile() || realpathSync(path).toLowerCase() !== resolve(path).toLowerCase()) return undefined;
  const digest = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
      digest.update(buffer.subarray(0, count));
    }
    return digest.digest('hex');
  } finally {
    closeSync(fd);
  }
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
) {
  if (basename(command).toLowerCase() !== 'deepseek harness.exe' || !isAbsolute(command)) return undefined;
  const install = dirname(command);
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
  return Object.entries(DESKTOP_RC5_FILES).every(
    ([path, expected]) => desktopFileHash(join(install, path)) === expected,
  )
    ? DESKTOP_RC5
    : undefined;
}

/** A shared volume can contain attacker-written ancestor config. Admit only audited bootstraps. */
export function auditedWindowsAcpStartup(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  explicitDshRoot?: string,
): 'dsh-0.2.0-rc.2' | typeof DESKTOP_RC5 | undefined {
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
    if (
      (rest.length !== 2 && !managedPatch) ||
      rest[0] !== '--profile' ||
      rest[1] !== 'acp' ||
      hash(entry) !== DSH_HASHES.entry
    )
      return undefined;
    if (
      hash(join(dirname(entry), 'profile-boot.js')) !==
        'c53d4e2caf21428e263b525e657dafaf63fd183f7ef016aabda56af7998b6c4f' ||
      hash(join(dirname(entry), 'profile-boot-BZ2ZjNWi.js')) !==
        'c394b2aa2ce08a3b1fcc8c544257c7d689dd4d0b1cfaf8602687e65eeaba5aa1'
    )
      return undefined;
    const manifest: unknown = JSON.parse(readFileSync(join(dirname(dirname(entry)), 'package.json'), 'utf8'));
    if (
      !manifest ||
      typeof manifest !== 'object' ||
      !('name' in manifest) ||
      manifest.name !== '@deepseek-ai/dsh' ||
      !('version' in manifest) ||
      manifest.version !== '0.2.0-rc.2'
    )
      return undefined;
    const require = createRequire(entry);
    for (const module of ['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-acp'] as const) {
      if (hash(require.resolve(module)) !== DSH_HASHES[module]) return undefined;
    }
    const configuredHome = variable('DSH_HOME')?.trim();
    // Relative/tilde homes would resolve differently in the isolated child cwd.
    if (configuredHome && !isAbsolute(configuredHome)) return undefined;
    const userProfile = variable('USERPROFILE');
    if (!configuredHome && userProfile && resolve(userProfile).toLowerCase() !== homedir().toLowerCase())
      return undefined;
    const home = resolve(configuredHome || join(homedir(), '.dsh'));
    const profile = join(home, 'profiles', 'acp');
    if (![home, profile].every((path) => noOpPatch(join(path, 'cordis.patch.yml')))) return undefined;
    if (!existsSync(join(profile, 'package.json'))) {
      return !existsSync(profile) || readdirSync(profile).length === 0 ? 'dsh-0.2.0-rc.2' : undefined;
    }
    const config: unknown = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'));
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
    return 'dsh-0.2.0-rc.2';
  } catch {
    return undefined;
  }
}
