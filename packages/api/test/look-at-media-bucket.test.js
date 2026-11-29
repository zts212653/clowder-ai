import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setupMediaBucket } from '../../../scripts/lib/look-at-media.mjs';
import { ask, BUCKET, cloud, fixture, POLICY, PROJECT } from './helpers/look-at-media-fake-cloud.js';

// Review P1 (codex61-sol, #7452@06ac037, @1555daa): setup and every question read the bucket back and hold it
// to the approved policy: private, every object deleted 7 days after it was written, nothing that delays that
// deletion (holds, retention, versioning), the approved location and class. A drifted bucket gets nothing.
test('setup creates the approved bucket and reports what it read back', async () => {
  const f = fixture();
  try {
    const fresh = cloud({ bucket: null });
    await assert.rejects(ask(fresh, f, { files: [f.file('a.mp4')] }), (error) => {
      assert.equal(error.code, 'setup');
      assert.match(error.message, /--setup/u);
      return true;
    });
    const summary = await setupMediaBucket({ send: fresh.send, projectId: PROJECT, bucket: BUCKET, policy: POLICY });
    assert.deepEqual(fresh.state.bucket, POLICY, 'the approved policy is what gets created');
    assert.deepEqual(summary, {
      bucket: BUCKET,
      location: 'US-CENTRAL1',
      storageClass: 'STANDARD',
      uniformBucketLevelAccess: true,
      publicAccessPrevention: 'enforced',
      deleteAfterDays: 7,
      softDeleteSeconds: '0',
    });
    await setupMediaBucket({ send: fresh.send, projectId: PROJECT, bucket: BUCKET, policy: POLICY });
    assert.equal(fresh.state.sent.filter(({ request }) => request.method === 'POST').length, 1, 'setup is idempotent');
    // Google adds read-only metadata to what it returns; that is not drift.
    const live = cloud({ bucket: { ...POLICY, id: BUCKET, metageneration: '1', timeCreated: '2026-11-25T09:00:00Z' } });
    assert.equal((await ask(live, f, { files: [f.file('b.mp4')] })).answer, 'Two frames flicker at 0:03.');
  } finally {
    f.dispose();
  }
});

test('a bucket off the approved policy is refused before any upload or question', async () => {
  const f = fixture();
  try {
    const iam = POLICY.iamConfiguration;
    const drifted = {
      fineGrained: { ...POLICY, iamConfiguration: { ...iam, uniformBucketLevelAccess: { enabled: false } } },
      inherited: { ...POLICY, iamConfiguration: { ...iam, publicAccessPrevention: 'inherited' } },
      softDelete: { ...POLICY, softDeletePolicy: { retentionDurationSeconds: '604800' } },
      prefixed: {
        ...POLICY,
        lifecycle: {
          rule: [{ action: { type: 'Delete' }, condition: { age: 7, matchesPrefix: ['never-matches-media/'] } }],
        },
      },
      noDelete: { ...POLICY, lifecycle: { rule: [] } },
      // Each of these keeps objects past day 7 although the Delete rule is in place (official object holds,
      // Bucket Lock / retention and versioning docs, read 11-25).
      eventHold: { ...POLICY, defaultEventBasedHold: true },
      retention: { ...POLICY, retentionPolicy: { retentionPeriod: '31536000' } },
      objectRetention: { ...POLICY, objectRetention: { mode: 'Enabled' } },
      versioning: { ...POLICY, versioning: { enabled: true } },
      archive: { ...POLICY, storageClass: 'ARCHIVE' },
      elsewhere: { ...POLICY, location: 'EU' },
    };
    for (const [label, bucket] of Object.entries(drifted)) {
      const c = cloud({ bucket });
      await assert.rejects(
        setupMediaBucket({ send: c.send, projectId: PROJECT, bucket: BUCKET, policy: POLICY }),
        /approved/u,
        label,
      );
      await assert.rejects(ask(c, f, { files: [f.file('a.mp4')] }), (error) => error.code === 'setup', label);
      assert.deepEqual([c.state.uploads.length, c.state.asks.length], [0, 0], label);
    }
  } finally {
    f.dispose();
  }
});
