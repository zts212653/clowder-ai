import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Per-state-file serialized writer. Every installation/activation step keeps its
 * own receipt for crash recovery, but concurrent priority plugins must never race
 * on the shared temporary name Windows sees as `EPERM`/`EBUSY` or on a reordered
 * `rename`. A single in-process chain plus a unique temporary file keeps each
 * completed step durable while coalescing bursts into the newest journal state.
 */
class InitialPluginJournalWriter {
  private tail: Promise<void> = Promise.resolve();
  private pending: Promise<void> | undefined;
  private latest: unknown;

  constructor(private readonly statePath: string) {}

  write(journal: unknown): Promise<void> {
    this.latest = journal;
    if (this.pending) return this.pending;
    const promise = this.tail
      .catch(() => undefined)
      .then(async () => {
        // The queued slot now starts; any later save chains a fresh write that
        // observes the newest in-memory journal at its own execution time.
        if (this.pending === promise) this.pending = undefined;
        await writeInitialPluginJournalAtomically(this.statePath, this.latest);
      });
    this.pending = promise;
    this.tail = promise;
    return promise;
  }

  async settled(): Promise<void> {
    await this.tail;
  }
}

const writers = new Map<string, InitialPluginJournalWriter>();

function writerFor(statePath: string): InitialPluginJournalWriter {
  const key = resolve(statePath);
  let writer = writers.get(key);
  if (!writer) {
    writer = new InitialPluginJournalWriter(key);
    writers.set(key, writer);
  }
  return writer;
}

async function writeInitialPluginJournalAtomically(statePath: string, journal: unknown): Promise<void> {
  const directory = dirname(statePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A unique sibling name is required: a shared `.initial-plugin-installation.tmp`
  // lets a second writer truncate or rename the first writer's receipt.
  const temporary = join(directory, `.${basename(statePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(journal)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, statePath);
  } catch (error) {
    try {
      await unlink(temporary);
    } catch {
      // Preserve the write/rename failure; temporary cleanup is best effort.
    }
    throw error;
  }
}

/** Persist the initial-installation receipt through the shared serialized chain. */
export function saveInitialPluginJournal(statePath: string, journal: unknown): Promise<void> {
  return writerFor(statePath).write(journal);
}

/** Test/shutdown barrier: resolves once every queued journal write for this path settled. */
export async function initialPluginJournalWritesSettled(statePath: string): Promise<void> {
  await writers.get(resolve(statePath))?.settled();
}
