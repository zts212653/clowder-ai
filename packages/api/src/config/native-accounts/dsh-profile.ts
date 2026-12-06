import { readFileSync, statSync } from 'node:fs';

export function readDshNativeFile(path: string): string | undefined {
  try {
    if (statSync(path).size > 4_000_000) throw new Error('native_config_too_large');
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
