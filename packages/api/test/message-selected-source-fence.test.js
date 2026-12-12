import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageKeys } from '../dist/domains/cats/services/stores/redis-keys/message-keys.js';
import { ThreadKeys } from '../dist/domains/cats/services/stores/redis-keys/thread-keys.js';
import { selectedSourceRedisFixture as fixture } from './helpers/message-selected-source-redis-fixture.js';

for (const change of ['membership-revoked', 'membership-aba', 'publisher-withdrawn', 'origin-withdrawn']) {
  test('published read witness rejects ' + change, async (t) => {
    const f = await fixture();
    t.after(() => f.close());
    const [publisher, origin] = f.refs;
    const begun = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const read = () =>
      Promise.all(f.refs.map(({ messageId }) => f.redis.hget(MessageKeys.detail(messageId), 'content')));
    assert.deepEqual(await f.run(read), ['original', 'original']);
    const pending = f.run(async () => {
      const previous = await read();
      begun.resolve();
      await finish.promise;
      return previous;
    });
    await begun.promise;
    try {
      if (change.startsWith('membership')) {
        const key = ThreadKeys.userList(f.owner);
        await f.redis.zrem(key, publisher.threadId);
        if (change === 'membership-aba') await f.redis.zadd(key, 1, publisher.threadId);
      } else {
        const source = change === 'publisher-withdrawn' ? publisher : origin;
        await f.redis.hset(MessageKeys.detail(source.messageId), 'recall', '{"version":1,"exposure":"none"}');
      }
    } finally {
      finish.resolve();
    }
    assert.equal(await pending, null);
  });
}
