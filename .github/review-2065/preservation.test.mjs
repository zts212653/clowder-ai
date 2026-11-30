import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { verifyPreservation } from './preservation.mjs';

const sha = value => createHash('sha256').update(value).digest('hex').toUpperCase();
const entry = (path, contents) => ({ path, size: Buffer.byteLength(contents), sha256: sha(contents) });
const before = [
  entry('data/logs/main.log', 'old diagnostic\n'),
  entry('data/redis/dump.rdb', 'old session'),
  entry('evidence.sqlite', 'old sqlite'),
  entry('uploads/original.txt', 'old attachment'),
  entry('project/.cat-cafe/workspace/linked-roots.json', 'old mapping'),
];
test('the coordinated quit may append to main.log only when all original bytes remain', () => {
  const after = before.map(v => ({ ...v }));
  after[0] = entry('data/logs/main.log', 'old diagnostic\ncoordinated quit\n');
  const result = verifyPreservation(before, after, () => before[0].sha256);
  assert.equal(result.protectedDataUnchanged, true);
  assert.deepEqual(result.diagnosticAppends, [{ path: before[0].path, bytesAdded: 17 }]);
});
test('Redis, SQLite, attachment, and mapping changes remain blocking', () => {
  for (const index of [1, 2, 3, 4]) {
    const after = before.map(v => ({ ...v }));
    after[index] = entry(before[index].path, 'changed');
    assert.throws(() => verifyPreservation(before, after, () => before[0].sha256));
  }
});
test('a rewritten diagnostic prefix, removed file, or new file is rejected', () => {
  const rewritten = [entry(before[0].path, 'rewritten diagnostic prefix\n'), ...before.slice(1)];
  assert.throws(() => verifyPreservation(before, rewritten, () => sha('different bytes')));
  assert.throws(() => verifyPreservation(before, before.slice(1), () => before[0].sha256));
  assert.throws(() => verifyPreservation(before, [...before, entry('new.sqlite', 'new')], () => before[0].sha256));
});
