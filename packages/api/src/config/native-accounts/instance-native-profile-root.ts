import { isAbsolute, join } from 'node:path';

/** Use the instance's writable storage when an embedded Host cannot stage files under the login home. */
export function instanceNativeProfileRoot(home: string, defaultRoot: string, profileId: string): string {
  const legacy = join(home, defaultRoot);
  const instance = process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT?.trim();
  return instance && isAbsolute(instance) && process.permission?.has('fs.write', join(legacy, profileId)) === false
    ? join(instance, defaultRoot)
    : legacy;
}
