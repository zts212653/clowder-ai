import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { selectedSourceRedisFixture as fixture } from './helpers/message-selected-source-redis-fixture.js';

for (const stop of ['abort', 'deadline']) {
  test('published source fence releases its Redis witness on ' + stop + ' before the read settles', async (t) => {
    const f = await fixture();
    t.after(() => f.close());
    const baseline = await f.clients();
    const abort = new AbortController();
    const begun = Promise.withResolvers();
    const release = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const pending = f.run(
      async () => {
        begun.resolve();
        await release.promise;
        finished.resolve();
        throw new Error('late reader error');
      },
      { signal: abort.signal, deadlineAt: Date.now() + 1000 },
    );
    const observed = assert.rejects(pending, { name: stop === 'abort' ? 'AbortError' : 'TimeoutError' });
    await begun.promise;
    try {
      assert.equal([...(await f.clients())].filter((id) => !baseline.has(id)).length, 1);
      if (stop === 'abort') abort.abort();
      await observed;
      assert.deepEqual(
        [...(await f.clients())].filter((id) => !baseline.has(id)),
        [],
      );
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
}
