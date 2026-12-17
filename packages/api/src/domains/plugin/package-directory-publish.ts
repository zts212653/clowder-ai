import { rename, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { ExternalPluginRuntimeError } from './external-runtime/types.js';

export const PACKAGE_RENAME_RETRIES = 3;

function isWindowsLock(code?: string): boolean {
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
}

/** Retry the whole tree, not every recursive level. Mapped native images need retirement instead. */
export async function removePackageDirectory(root: string): Promise<void> {
  for (let retries = 0; ; retries++) {
    try {
      await rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const { code, path } = error as NodeJS.ErrnoException;
      if (!isWindowsLock(code) || retries === 3 || path?.toLowerCase().endsWith('.node')) throw error;
      await delay(100);
    }
  }
}

/** Keep the atomic publish boundary. A scanner can still hold a newly verified file on Windows. */
export async function publishPackageDirectory(source: string, target: string, signal?: AbortSignal): Promise<void> {
  for (let retries = 0; ; retries++) {
    signal?.throwIfAborted();
    try {
      await rename(source, target);
      return;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (!isWindowsLock(code)) throw cause;
      if (retries === PACKAGE_RENAME_RETRIES) {
        throw new ExternalPluginRuntimeError('PACKAGE_STAGE_BUSY', 'Package directory is still locked', { cause });
      }
      await delay(300, undefined, { signal });
    }
  }
}
