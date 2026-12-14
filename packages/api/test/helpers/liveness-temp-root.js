import { existsSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';

export const LINUX_SHARED_TEMP = '/dev/shm';
export const TMPFS_MAGIC = 0x01021994;
export const DEFAULT_MIN_SHARED_TEMP_BYTES = 256 * 1024 * 1024;

export function livenessTempRoot({
  minBytes = DEFAULT_MIN_SHARED_TEMP_BYTES,
  platform = process.platform,
  sharedTemp = LINUX_SHARED_TEMP,
  exists = existsSync,
  statfs = statfsSync,
  fallback = tmpdir,
} = {}) {
  // Measure SQLite execution and lock contention without the runner's disk writeback.
  // The file-backed checkpoint suite still exercises publication and recovery.
  if (platform !== 'linux' || !exists(sharedTemp)) return fallback();
  const { type, bavail, bsize } = statfs(sharedTemp);
  // Reserve space for the corpus, FTS and WAL, including on small container mounts.
  return type === TMPFS_MAGIC && bavail * bsize >= minBytes ? sharedTemp : fallback();
}
