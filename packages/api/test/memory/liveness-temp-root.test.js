import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LINUX_SHARED_TEMP, livenessTempRoot, TMPFS_MAGIC } from '../helpers/liveness-temp-root.js';

describe('livenessTempRoot', () => {
  it('uses /dev/shm on Linux when tmpfs has enough available headroom', () => {
    const root = livenessTempRoot({
      minBytes: 512 * 1024 * 1024,
      platform: 'linux',
      exists: (path) => path === LINUX_SHARED_TEMP,
      statfs: () => ({ type: TMPFS_MAGIC, bavail: 200_000, bsize: 4096 }),
      fallback: () => '/fallback-tmp',
    });
    assert.equal(root, LINUX_SHARED_TEMP);
  });

  it('falls back to tmpdir when /dev/shm is below minBytes, non-tmpfs, missing, or off Linux', () => {
    assert.equal(
      livenessTempRoot({
        minBytes: 512 * 1024 * 1024,
        platform: 'linux',
        exists: () => true,
        statfs: () => ({ type: TMPFS_MAGIC, bavail: 10_000, bsize: 4096 }),
        fallback: () => '/fallback-tmp',
      }),
      '/fallback-tmp',
    );
    assert.equal(
      livenessTempRoot({
        platform: 'linux',
        exists: () => true,
        statfs: () => ({ type: 0xef53, bavail: 500_000, bsize: 4096 }),
        fallback: () => '/fallback-tmp',
      }),
      '/fallback-tmp',
    );
    assert.equal(
      livenessTempRoot({
        platform: 'linux',
        exists: () => false,
        statfs: () => {
          throw new Error('should not stat missing path');
        },
        fallback: () => '/fallback-tmp',
      }),
      '/fallback-tmp',
    );
    assert.equal(
      livenessTempRoot({
        platform: 'darwin',
        exists: () => true,
        statfs: () => {
          throw new Error('should not stat off Linux');
        },
        fallback: () => '/fallback-tmp',
      }),
      '/fallback-tmp',
    );
  });
});
