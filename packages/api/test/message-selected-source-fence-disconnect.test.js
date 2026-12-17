import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { selectedSourceRedisFixture as fixture } from './helpers/message-selected-source-redis-fixture.js';

test('a lost published source WATCH refuses the old read and never opens a replacement witness', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const baseline = await f.clients();
  const begun = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const pending = f.run(async () => {
    begun.resolve();
    await release.promise;
    finished.resolve();
    return 'stale message';
  });
  await begun.promise;
  try {
    const watching = [...(await f.clients())].filter((id) => !baseline.has(id));
    assert.equal(watching.length, 1);
    // The exact witnessed socket belongs only to this test's owned Redis.
    assert.equal(await f.redis.client('KILL', 'ID', watching[0]), 1);
    assert.equal(await pending, null);
  } finally {
    release.resolve();
    await pending.catch(() => {});
  }
  await finished.promise;
  await nextTurn();
  assert.deepEqual(
    [...(await f.clients())].filter((id) => !baseline.has(id)),
    [],
  );
});
