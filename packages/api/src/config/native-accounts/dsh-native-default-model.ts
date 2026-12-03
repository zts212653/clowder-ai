import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { resolveLaunchDshHome } from '../../routes/native-dsh-home.js';
import { type DshNativeLaunch, inspectDshNativeLaunch } from './dsh-installation.js';
import { readDshNativeFile } from './dsh-profile.js';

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
  disabled: z.boolean().optional(),
  config: z.unknown().optional(),
  insert: z.unknown().optional(),
  remove: z.unknown().optional(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
});
const selection = z.object({ provider: z.string().trim().min(1), model: z.string().trim().min(1) });

function readRows(path: string) {
  const document = parseDocument(readDshNativeFile(path) ?? '[]');
  if (document.errors.length || document.warnings.length) throw new Error('native_profile_ambiguous');
  return row.array().parse(document.toJS({ maxAliasCount: 0 }));
}

/** Read a literal route from the qualified CLI's own ACP bundle and profile layers without booting its SDK. */
export function readDshNativeDefaultModel(launch: DshNativeLaunch, env: Readonly<Record<string, string | undefined>>) {
  try {
    const actual = inspectDshNativeLaunch(launch);
    if (!actual || actual.packagePath !== launch.packagePath || actual.profile !== launch.profile) return undefined;
    const home = resolveLaunchDshHome(env);
    const profile = join(home, 'profiles', actual.profile);
    profileManifest.parse(JSON.parse(readDshNativeFile(join(profile, 'package.json')) ?? 'null'));
    const appPath = createRequire(actual.packagePath).resolve('@deepseek-ai/dsh-acp-app/package.json');
    const manifest = appManifest.parse(JSON.parse(readDshNativeFile(appPath) ?? 'null'));
    const bundleAcp = readRows(join(dirname(appPath), manifest.dsh.bundle.patch))
      .flatMap((entry) => (entry.insert === undefined ? [] : row.array().parse(entry.insert)))
      .filter((entry) => entry.id === 'acp');
    if (bundleAcp.length !== 1 || bundleAcp[0].name !== acpPlugin || bundleAcp[0].disabled) return undefined;
    let route = bundleAcp[0].config;
    for (const patch of [join(profile, 'cordis.patch.yml'), join(home, 'cordis.patch.yml')]) {
      const rows = readRows(patch);
      if (
        rows.some((entry) =>
          [entry.insert, entry.remove, entry.before, entry.after].some((value) => value !== undefined),
        )
      )
        return undefined;
      const entries = rows.filter((entry) => entry.id === 'acp');
      const entry = entries[0];
      if (entries.length > 1 || entry?.disabled || (entry?.name !== undefined && entry.name !== acpPlugin))
        return undefined;
      if (entry?.config !== undefined) route = entry.config;
    }
    const { provider, model } = selection.parse(route);
    return JSON.stringify([provider, model]);
  } catch {
    return undefined;
  }
}
