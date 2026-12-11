import type { RedisClient } from '@cat-cafe/shared/utils';
import type Database from 'better-sqlite3';
import {
  MESSAGE_ADMISSION_PENDING,
  type MessageAdmission,
  messageAdmissionSchema,
} from '../../../cats/services/stores/message-admission.js';
import { messageFrom } from '../../../cats/services/stores/message-from.js';
import type { IMessageStore } from '../../../cats/services/stores/ports/MessageStore.js';
import type { LifecycleHookRegistry } from './declared-lifecycle-hooks.js';
import { dispatchLifecycleNotification } from './dispatch-lifecycle-notification.js';

export const ADMISSION_BATCH_SIZE = 32;
const RETRY_MS = 2_000;

export function createMessageAdmissionJournal(db: Database.Database, redis?: RedisClient) {
  if (redis) {
    return {
      pending: (now: number) =>
        redis.zrangebyscore(MESSAGE_ADMISSION_PENDING, '-inf', now, 'LIMIT', 0, ADMISSION_BATCH_SIZE),
      complete: (member: string) => redis.zrem(MESSAGE_ADMISSION_PENDING, member),
      defer: (member: string, next: number) => redis.zadd(MESSAGE_ADMISSION_PENDING, next, member),
      import: (entries: MessageAdmission[]) => {
        if (!entries.length) return;
        return redis.zadd(
          MESSAGE_ADMISSION_PENDING,
          'NX',
          ...entries.flatMap((entry) => [entry.timestamp, JSON.stringify(entry)]),
        );
      },
      committed: (_entry: MessageAdmission) => {}, // Redis appends the coordinate atomically with Message/Queue.
    };
  }

  db.exec(`CREATE TABLE IF NOT EXISTS message_admission_pending (
    member TEXT PRIMARY KEY, due_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS message_admission_due ON message_admission_pending(due_at);`);
  const add = db.prepare('INSERT OR IGNORE INTO message_admission_pending VALUES (?, ?)');
  const append = (entry: MessageAdmission) => {
    add.run(JSON.stringify(entry), entry.timestamp);
  };
  const importEntries = db.transaction((entries: MessageAdmission[]) => entries.forEach(append));
  const pending = db
    .prepare('SELECT member FROM message_admission_pending WHERE due_at <= ? ORDER BY due_at, rowid LIMIT ?')
    .pluck();
  const remove = db.prepare('DELETE FROM message_admission_pending WHERE member = ?');
  const defer = db.prepare('UPDATE message_admission_pending SET due_at = ? WHERE member = ?');
  return {
    pending: (now: number) => pending.all(now, ADMISSION_BATCH_SIZE) as string[],
    complete: (member: string) => remove.run(member),
    defer: (member: string, next: number) => defer.run(next, member),
    import(entries: MessageAdmission[]) {
      importEntries(entries);
    },
    committed: append,
  };
}

/** Drain committed coordinates singly. A failure or stop leaves the coordinate pending. */
export function createMessageAdmissionDelivery(options: {
  registry: LifecycleHookRegistry;
  messages: Pick<IMessageStore, 'getById'>;
  journal: ReturnType<typeof createMessageAdmissionJournal>;
  onError: (error: unknown, pluginId?: string) => void;
}) {
  const { registry, messages, journal, onError } = options;
  const lifetime = new AbortController();
  const active = () => !lifetime.signal.aborted && registry.bindings('message.admitted').length > 0;
  let running: Promise<void> | undefined;

  async function deliver(member: string): Promise<boolean> {
    const entry = messageAdmissionSchema.parse(JSON.parse(member));
    const source = await messages.getById(entry.messageId);
    if (!active()) return false;
    if (
      !source ||
      source.threadId !== entry.threadId ||
      source.userId !== entry.ownerUserId ||
      source.deletedAt ||
      source._tombstone ||
      source.recall
    )
      return true;
    const sender = messageFrom(source);
    if (sender.kind !== 'user' || sender.userId !== entry.ownerUserId) return true;
    return dispatchLifecycleNotification(
      registry,
      'message.admitted',
      {
        ...entry,
        content: source.content,
      },
      (pluginId, error) => onError(error, pluginId),
      lifetime.signal,
    );
  }

  function flush() {
    if (!active()) return Promise.resolve();
    return (running ??= Promise.resolve()
      .then(async () => {
        for (const member of await journal.pending(Date.now())) {
          if (!active()) return;
          const accepted = await deliver(member).catch((error: unknown) => {
            onError(error);
            return false;
          });
          if (!active()) return;
          if (accepted) await journal.complete(member);
          else await journal.defer(member, Date.now() + RETRY_MS);
        }
      })
      .catch((error: unknown) => {
        if (!lifetime.signal.aborted) onError(error);
      })
      .finally(() => {
        running = undefined;
      }));
  }

  const timer = setInterval(() => void flush(), RETRY_MS);
  timer.unref();
  void flush();
  return {
    active,
    flush,
    committed(entry: MessageAdmission) {
      try {
        journal.committed(entry);
        void flush();
      } catch (error) {
        onError(error);
      }
    },
    async close() {
      lifetime.abort();
      clearInterval(timer);
      await running;
    },
  };
}
