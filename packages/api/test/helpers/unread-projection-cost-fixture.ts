import type { RedisClient } from '@cat-cafe/shared/utils';
import { MessageKeys } from '../../src/domains/cats/services/stores/redis-keys/message-keys.js';

export function unreadProjectionFixture(
  count: number,
  failBatch?: number,
  onBatch?: (batch: number) => void,
  hashOverrides: ReadonlyArray<Record<string, string>> = [],
) {
  const threadId = 'reader-cost';
  const cursor = '0000000000001-000000-c0ffee00';
  const ids = Array.from({ length: count }, (_, i) => `${String(i + 2).padStart(13, '0')}-000000-c0ffee00`);
  const rawExtra = JSON.stringify({ scheduler: { hiddenTrigger: false }, fixture: 'x'.repeat(4096) });
  let extraBytesRead = 0;
  let outstandingRows = 0;
  let maxOutstandingRows = 0;
  let batches = 0;
  let positionReads = 0;
  let threadIdReads = 0;
  let foldedRows = 0;
  const foldedBeforeBatch: number[] = [];
  const indexByKey = new Map(ids.map((id, i) => [MessageKeys.detail(id), i]));
  function readFields(key: string, names: readonly string[]): Array<string | null> {
    const index = indexByKey.get(key);
    if (index === undefined) throw new Error('Unexpected fixture field read');
    const hash: Record<string, string> = {
      userId: 'owner',
      catId: `agent-${index}`,
      mentionsUser: index % 333 === 0 ? '1' : '0',
      deliveryStatus: 'delivered',
      threadId,
      extra: rawExtra,
      ...hashOverrides[index],
    };
    const fields = names.map((name) => hash[name] ?? null);
    if (names.includes('extra')) extraBytesRead += Buffer.byteLength(rawExtra);
    if (names.includes('threadId')) threadIdReads++;
    outstandingRows++;
    maxOutstandingRows = Math.max(maxOutstandingRows, outstandingRows);
    let consumed = false;
    Object.defineProperty(fields, names.indexOf('mentionsUser'), {
      get() {
        if (!consumed) {
          consumed = true;
          foldedRows++;
          outstandingRows--;
        }
        return hash.mentionsUser;
      },
    });
    return fields;
  }
  const redis = {
    pipeline() {
      const commands: Array<{
        kind: string;
        key: string;
        min?: string | number;
        max?: string | number;
        fields?: string[];
      }> = [];
      const pipeline = {
        hget(key: string) {
          commands.push({ kind: 'position', key });
          return pipeline;
        },
        zscore(key: string) {
          commands.push({ kind: 'position', key });
          return pipeline;
        },
        zrangebyscore(key: string, min: string | number, max: string | number) {
          commands.push({ kind: 'range', key, min, max });
          return pipeline;
        },
        hmget(key: string, ...fields: string[]) {
          commands.push({ kind: 'fields', key, fields });
          return pipeline;
        },
        async exec() {
          if (commands[0]?.kind === 'position') positionReads += commands.length;
          if (commands[0]?.kind === 'fields') {
            batches++;
            foldedBeforeBatch.push(foldedRows);
            if (batches === failBatch) return null;
            onBatch?.(batches);
          }
          return commands.map((command): [null, unknown] => {
            if (command.kind === 'position') return [null, '0'];
            if (command.kind === 'range') return [null, command.max === '+inf' ? ids : []];
            return [null, readFields(command.key, command.fields ?? [])];
          });
        },
      };
      return pipeline;
    },
  } as unknown as RedisClient;
  return {
    redis,
    cursors: [{ threadId, afterId: cursor }],
    stats: () => ({
      batches,
      positionReads,
      threadIdReads,
      foldedRows,
      maxOutstandingRows,
      outstandingRows,
      extraBytesRead,
      foldedBeforeBatch,
    }),
  };
}
