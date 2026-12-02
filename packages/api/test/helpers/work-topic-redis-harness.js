import { Redis } from 'ioredis';
import { ownedRedisFixture } from './owned-redis-fixture.js';

/**
 * Isolated Redis for the work-topic atomic-write tests.
 *
 * Order of preference:
 * 1. `WORK_TOPIC_TEST_REDIS_URL` — an explicitly named isolated instance (Windows).
 * 2. The repo's isolated runner: `CAT_CAFE_REDIS_TEST_ISOLATED=1` + `REDIS_URL`
 *    (used by `pnpm test:api:redis -- <command>`).
 * 3. The repo's owned child Redis via a unix socket (default redis lane).
 *
 * The production port (6399) and the production database are refused.
 */
export function workTopicRedisFixture(label) {
  const explicit = process.env.WORK_TOPIC_TEST_REDIS_URL?.trim();
  const isolated = process.env.CAT_CAFE_REDIS_TEST_ISOLATED === '1' ? process.env.REDIS_URL?.trim() : undefined;
  const url = explicit || isolated;
  if (!url) {
    const owned = ownedRedisFixture(label);
    return { mode: 'owned', client: (keyPrefix = '') => owned.client(keyPrefix) };
  }
  if (/:6399(?:\/|$)/.test(url)) {
    throw new Error('refusing the production Redis port; pass an isolated instance');
  }
  const clients = [];
  return {
    mode: 'tcp',
    client(keyPrefix = '') {
      const client = new Redis(url, { keyPrefix, lazyConnect: false, maxRetriesPerRequest: 1 });
      client.on('error', () => {});
      clients.push(client);
      return client;
    },
    close() {
      for (const client of clients) client.disconnect();
    },
  };
}
