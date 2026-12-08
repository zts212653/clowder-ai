import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  artifactMessageHash,
  MESSAGE_WORK_LINK_FIELDS,
} from '../../dist/domains/cats/services/stores/redis/redis-message-artifact-fields.js';

const projectedExtra = (raw) => {
  const fields = MESSAGE_WORK_LINK_FIELDS.map((field) => (field === 'extra' ? raw : null));
  return artifactMessageHash(fields, true)?.extra;
};

test('work-only hashes keep rich publications and visibility fields while skipping massive telemetry', () => {
  const rich = { v: 1, blocks: [{ kind: 'file', name: '[]\" report.md' }] };
  const scheduler = { hiddenTrigger: true };
  const systemKind = 'content_modification_receipt';
  const telemetry = { rich: 'untrusted nested key', text: 'large trace payload. '.repeat(250_000) };
  const raw = JSON.stringify({ telemetry, rich, scheduler, systemKind });
  const slim = projectedExtra(raw);
  assert.deepEqual(JSON.parse(slim), { rich, scheduler, systemKind });
  assert.ok(Buffer.byteLength(slim) < 300);
  assert.equal(projectedExtra(raw.slice(0, -1)), undefined, 'reject incomplete extra consistently with full hydration');
});
