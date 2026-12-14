import { randomUUID } from 'node:crypto';
import { MessageKeys } from '../../dist/domains/cats/services/stores/redis-keys/message-keys.js';
import { ThreadKeys } from '../../dist/domains/cats/services/stores/redis-keys/thread-keys.js';
import { redisPublishedSnapshotFence } from '../../dist/domains/plugin/host-surface/conversation/plugin-published-snapshot-redis.js';
import { ownedRedisFixture } from './owned-redis-fixture.js';

const owned = ownedRedisFixture('published-source-fence', { windowsTcp: true });

export async function selectedSourceRedisFixture() {
  const owner = 'owner-' + randomUUID();
  const refs = [
    { threadId: 'thread-' + randomUUID(), messageId: 'publisher-' + randomUUID() },
    { threadId: 'thread-' + randomUUID(), messageId: 'origin-' + randomUUID() },
  ];
  const redis = owned.client();
  await redis.connect();
  for (const { threadId, messageId } of refs) {
    await redis.hset(MessageKeys.detail(messageId), 'content', 'original');
    await redis.zadd(ThreadKeys.userList(owner), 1, threadId);
  }
  const clients = async () =>
    new Set(
      (await redis.client('LIST'))
        .trim()
        .split('\n')
        .map((line) => line.match(/^id=(\d+)/)?.[1]),
    );
  const fence = redisPublishedSnapshotFence(redis);
  return {
    redis,
    owner,
    refs,
    clients,
    run: (read, options = {}) =>
      fence(refs, owner, read, {
        deadlineAt: options.deadlineAt ?? Date.now() + 5000,
        signal: options.signal,
        assertCurrent() {
          options.signal?.throwIfAborted();
        },
      }),
    close() {
      redis.disconnect();
    },
  };
}
