import type { EventMemoryRecord } from '@cat-cafe/shared';
import type Database from 'better-sqlite3';
import type { PersistRecallEvents } from './recall-correlation-hook.js';

type Intent =
  | { kind: 'magic_word'; owner: string; event: Omit<EventMemoryRecord, 'summary'> }
  | { kind: 'recall'; arguments: Parameters<PersistRecallEvents> };

export class MemoryEventOutbox {
  #running?: Promise<void>;
  #timer?: ReturnType<typeof setInterval>;
  #closed = false;
  #deliver?: (intent: Intent) => Promise<void>;

  constructor(
    private readonly db: Database.Database,
    private readonly onError: (error: unknown) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS memory_event_outbox (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, attempted_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS memory_event_outbox_due ON memory_event_outbox(attempted_at)`);
  }

  enqueue(intent: Intent): void {
    const key =
      intent.kind === 'magic_word'
        ? [intent.kind, intent.owner, intent.event.threadId, intent.event.messageId, intent.event.type]
        : [intent.kind, intent.arguments[0], intent.arguments[1].map((event) => event.recallId)];
    this.db
      .prepare('INSERT OR IGNORE INTO memory_event_outbox (id, payload) VALUES (?, ?)')
      .run(JSON.stringify(key), JSON.stringify(intent));
    void this.flush();
  }

  start(deliver: (intent: Intent) => Promise<void>): void {
    this.#deliver = deliver;
    this.#timer = setInterval(() => void this.flush(), 2_000);
    this.#timer.unref();
    void this.flush();
  }

  flush(): Promise<void> {
    const deliver = this.#deliver;
    if (!deliver || this.#closed) return Promise.resolve();
    return (this.#running ??= Promise.resolve()
      .then(async () => {
        const rows = this.db
          .prepare('SELECT id, payload FROM memory_event_outbox ORDER BY attempted_at, rowid LIMIT 32')
          .all() as { id: string; payload: string }[];
        for (const { id, payload } of rows) {
          if (this.#closed) return;
          this.db.prepare('UPDATE memory_event_outbox SET attempted_at = ? WHERE id = ?').run(Date.now(), id);
          try {
            await deliver(JSON.parse(payload) as Intent);
            this.db.prepare('DELETE FROM memory_event_outbox WHERE id = ?').run(id);
          } catch (error) {
            this.onError(error);
          }
        }
      })
      .catch(this.onError)
      .finally(() => {
        this.#running = undefined;
      }));
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    await this.#running;
  }
}
