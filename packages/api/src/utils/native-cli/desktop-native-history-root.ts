import { isAbsolute, join, relative } from 'node:path';

/** Installed Desktop fixes the native home and Host data to one selected user-state root. */
export function resolveDesktopNativeHistoryRoot(directory: string, env = process.env): string | undefined {
  const { HOME: home, USERPROFILE: profile, CAT_CAFE_DATA_DIR: data } = env;
  if (!home || !profile || !data || ![home, profile, data].every(isAbsolute)) return;
  if (relative(home, profile) !== '' || relative(join(home, '.cat-cafe'), data) !== '') return;
  return join(home, directory);
}
