import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import type { AgyProfileConfig } from '@cat-cafe/shared';

function physicalIfPresent(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Locate the old native login namespace used by settings, quota and the interactive ACP login. */
export function resolveAgyProfileHome(catId: string, profile: AgyProfileConfig | undefined, existingOnly = false) {
  if (!profile || profile.enabled === false) return;
  const id = (profile.profileId ?? catId).trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  if (!id || id === '.' || id.includes('..')) throw new Error('Unsafe AGY profile id');
  if (!profile.model?.trim()) throw new Error('Explicit AGY profile model label is required.');

  const home = homedir();
  const selected = profile.homeRoot ?? process.env.CAT_CAFE_AGY_PROFILE_ROOT ?? join(home, '.cat-cafe', 'agy-profiles');
  const root = resolve(selected === '~' ? home : selected.startsWith('~' + sep) ? join(home, selected.slice(2)) : selected);
  const target = join(root, id);
  const gemini = join(target, '.gemini');
  const settings = join(gemini, 'antigravity-cli');
  const settingsFile = join(settings, 'settings.json');
  const cwd = join(target, 'cwd');
  for (const file of [target, gemini, settings, settingsFile, cwd]) {
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('AGY profile path must not be a symlink');
  }
  const physicalHome = physicalIfPresent(home) ?? resolve(home);
  const physicalTarget = physicalIfPresent(target) ?? join(physicalIfPresent(root) ?? root, relative(root, target));
  const physicalSettings = physicalIfPresent(settingsFile) ?? join(physicalTarget, '.gemini', 'antigravity-cli', 'settings.json');
  const userSettings = join(physicalHome, '.gemini', 'antigravity-cli');
  if (relative(physicalTarget, physicalHome) === '' || physicalSettings.startsWith(userSettings + sep))
    throw new Error('AGY profile resolves to the real user HOME or AGY settings');
  if (!existingOnly) {
    mkdirSync(settings, { recursive: true });
    mkdirSync(cwd, { recursive: true });
  }
  return target;
}
