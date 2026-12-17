import { parseArgs } from 'node:util';
import { createRedisClient } from '@cat-cafe/shared/utils';
import { InvocationUsageIndex } from '../domains/cats/services/stores/redis/invocation-usage-index.js';

const { values } = parseArgs({
  options: {
    'redis-url': { type: 'string' },
    'key-prefix': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log('Usage: node dist/scripts/backfill-invocation-usage-index.js --redis-url <url> [--key-prefix <prefix>]');
} else {
  const url = values['redis-url'];
  if (!url) throw new Error('--redis-url is required');
  const keyPrefix = values['key-prefix'];
  const redis = createRedisClient({ url, ...(keyPrefix === undefined ? {} : { keyPrefix }) });
  try {
    await new InvocationUsageIndex(redis).backfill();
    console.log('Invocation usage history index is ready');
  } finally {
    await redis.quit();
  }
}
