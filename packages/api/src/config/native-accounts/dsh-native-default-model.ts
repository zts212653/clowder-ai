import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { resolveLaunchDshHome } from '../../routes/native-dsh-home.js';
import { type DshNativeLaunch, inspectDshNativeLaunch } from './dsh-installation.js';
import { readDshNativeFile } from './dsh-profile.js';

export type DshDefaultsLaunch = Pick<DshNativeLaunch, 'command' | 'args' | 'projectRoot'>;

const acpPlugin = '@deepseek-ai/dsh-acp';
const profileManifest = z.object({
  dsh: z.object({
    profile: z.object({
      bundles: z.tuple([z.literal('@deepseek-ai/dsh-base'), z.literal('@deepseek-ai/dsh-acp-app')]),
    }),
  }),
});
const appManifest = z.object({
  name: z.literal('@deepseek-ai/dsh-acp-app'),
  version: z.literal('0.2.1-rc.2'),
  dsh: z.object({ bundle: z.object({ patch: z.literal('./cordis.patch.yml') }) }),
});
const row = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  group: z.boolean().optional(),
  disabled: z.boolean().optional(),
  config: z.unknown().optional(),
  insert: z.unknown().optional(),
  remove: z.unknown().optional(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
});
const unrelatedInsertion = z.object({ id: z.string(), name: z.string(), group: z.literal(false).optional() });
const selection = z.object({ provider: z.string().trim().min(1), model: z.string().trim().min(1) });

function readRows(path: string, required = false) {
  const text = readDshNativeFile(path);
  if (required && text === undefined) throw new Error('native_profile_missing');
  const document = parseDocument(text ?? '[]');
  if (document.errors.length || document.warnings.length) throw new Error('native_profile_ambiguous');
  return row.array().parse(document.toJS({ maxAliasCount: 0 }));
}

/** Read the literal ACP route without importing the member's plugins or booting a second carrier. */
export function readDshNativeDefaultModel(
  launch: DshDefaultsLaunch,
  env: Readonly<Record<string, string | undefined>>,
) {
  try {
    const start = launch.args.indexOf('--patch');
    const args = start === -1 ? launch.args : launch.args.slice(0, start);
    const patchArgs = start === -1 ? [] : launch.args.slice(start);
    const patches = patchArgs.filter((_, index) => index % 2 === 1);
    if (
      patches.length * 2 !== patchArgs.length ||
      patchArgs.some((arg, index) => (index % 2 === 0 ? arg !== '--patch' : !isAbsolute(arg)))
    )
      return undefined;
    const home = resolveLaunchDshHome(env);
    const actual = inspectDshNativeLaunch({ ...launch, args, env: { DSH_HOME: home } });
    if (!actual) return undefined;
    const profile = join(home, 'profiles', actual.profile);
    profileManifest.parse(JSON.parse(readDshNativeFile(join(profile, 'package.json')) ?? 'null'));
    const appPath = createRequire(actual.packagePath).resolve('@deepseek-ai/dsh-acp-app/package.json');
    const manifest = appManifest.parse(JSON.parse(readDshNativeFile(appPath) ?? 'null'));
    const bundleAcp = readRows(join(dirname(appPath), manifest.dsh.bundle.patch), true)
      .flatMap((entry) => (entry.insert === undefined ? [] : row.array().parse(entry.insert)))
      .filter((entry) => entry.id === 'acp');
    if (bundleAcp.length !== 1 || bundleAcp[0].name !== acpPlugin || bundleAcp[0].disabled || bundleAcp[0].group)
      return undefined;
    let route = bundleAcp[0].config;
    const profilePatches = [join(profile, 'cordis.patch.yml'), join(home, 'cordis.patch.yml')];
    for (const [index, patch] of [...profilePatches, ...patches].entries()) {
      const rows = readRows(patch, index >= profilePatches.length);
      if (
        rows.some(
          (entry) =>
            entry.group ||
            entry.remove !== undefined ||
            entry.before !== undefined ||
            entry.after !== undefined ||
            (entry.insert !== undefined &&
              unrelatedInsertion
                .array()
                .parse(entry.insert)
                .some(({ id }) => id === 'acp')),
        )
      )
        return undefined;
      const entries = rows.filter((entry) => entry.id === 'acp');
      const entry = entries[0];
      if (
        entries.length > 1 ||
        entry?.disabled ||
        entry?.insert !== undefined ||
        (entry?.name !== undefined && entry.name !== acpPlugin)
      )
        return undefined;
      if (entry?.config !== undefined) route = selection.parse(entry.config);
    }
    const { provider, model } = selection.parse(route);
    return JSON.stringify([provider, model]);
  } catch {
    return undefined;
  }
}
