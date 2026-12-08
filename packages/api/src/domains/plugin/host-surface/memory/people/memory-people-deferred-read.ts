import {
  deferredPersonMemoryReceiptSchema,
  type MemoryPeopleDeferredReadPort,
  peopleDeferredScanRequestSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { DeferredPersonMemoryReceiptKeys } from '../../../../memory/deferred-person-memory-redis-contract.js';
import { redisGlobLiteral } from '../../../../memory/people/person-memory-keys.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function createMemoryPeopleDeferredReadPort(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  redis: Pick<Redis, 'scan' | 'get' | 'options'>;
  assertActivation(): void;
}): MemoryPeopleDeferredReadPort {
  const { redis, ownerUserId } = options;
  return {
    async scanOwnerDeferredReceipts(input) {
      const { cursor } = peopleDeferredScanRequestSchema.parse(input);
      options.assertActivation();
      const caller = currentPluginCallContext(options.pluginInstanceId);
      if (
        caller?.catId !== 'user' ||
        caller.userId !== ownerUserId ||
        caller.memoryPrivateOwnerAccess !== true ||
        caller.memoryPeopleDeferredRead !== true
      ) {
        throw new Error('memory_people_deferred_read_access_denied');
      }
      await caller.assertCurrent();
      options.assertActivation();

      const clientPrefix = redis.options.keyPrefix ?? '';
      const physicalPrefix = clientPrefix + DeferredPersonMemoryReceiptKeys.receipt(ownerUserId, '');
      const [nextCursor, keys] = await redis.scan(
        cursor,
        'MATCH',
        `${redisGlobLiteral(physicalPrefix)}*`,
        'COUNT',
        200,
      );
      const records = await Promise.all(
        keys
          .filter((key) => key.startsWith(physicalPrefix))
          .map(async (key) => {
            const logicalKey = key.slice(clientPrefix.length);
            const value = await redis.get(logicalKey);
            if (!value) return null;
            const receipt = deferredPersonMemoryReceiptSchema.parse(JSON.parse(value));
            return receipt.ownerUserId === ownerUserId &&
              logicalKey === DeferredPersonMemoryReceiptKeys.receipt(ownerUserId, receipt.receiptId)
              ? value
              : null;
          }),
      );

      await caller.assertCurrent();
      options.assertActivation();
      return {
        nextCursor: nextCursor === '0' ? null : nextCursor,
        records: records.filter((record) => record !== null),
      };
    },
  };
}
