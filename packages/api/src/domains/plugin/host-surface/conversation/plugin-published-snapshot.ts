import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IMessageStore, StoredMessage } from '../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore, Thread } from '../../../cats/services/stores/ports/ThreadStore.js';

export type PublishedSnapshotCoordinate = { readonly threadId: string; readonly messageId: string };
export type PublishedSnapshotReadFence = <T>(
  references: readonly PublishedSnapshotCoordinate[],
  userId: string,
  read: () => Promise<T>,
  lifetime: { deadlineAt: number; signal?: AbortSignal; assertCurrent(): void },
) => Promise<T | null>;

type Scope = { readonly userId: string; readonly signal?: AbortSignal; assertCurrent(): Promise<void> };
type Sources = { readonly message: StoredMessage | null; readonly thread: Thread | null; readonly visible: Thread[] };
type SyncSnapshot = { readonly fingerprint: string; sourceAt(coordinate: string): Sources };
const MAX_REFS = 43;
const MAX_AGE_MS = 5000;
const id = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value.trim() === value);
const references = z
  .array(z.object({ threadId: id, messageId: id }).strict())
  .min(1)
  .max(MAX_REFS);
const coordinate = ({ threadId, messageId }: PublishedSnapshotCoordinate) => JSON.stringify([threadId, messageId]);

function gate() {
  let settle!: (value: boolean) => void;
  const result = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  return { result, settle };
}

function immediate<T>(value: T | Promise<T>): T | undefined {
  if (value && typeof value === 'object' && 'then' in value) {
    void Promise.resolve(value).catch(() => undefined);
    return undefined;
  }
  return value as T;
}

/** Match the synchronous store's original semantics by using the same rows for
 * every projection, then compare the underlying source and visibility index. */
function synchronousSnapshot(
  refs: readonly PublishedSnapshotCoordinate[],
  userId: string,
  messages: Pick<IMessageStore, 'getById'>,
  threads: Pick<IThreadStore, 'get' | 'list'>,
): SyncSnapshot | null {
  const rows = new Map<string, { message: StoredMessage | null; thread: Thread | null }>();
  for (const ref of refs) {
    const message = immediate(messages.getById(ref.messageId));
    const thread = immediate(threads.get(ref.threadId));
    if (message === undefined || thread === undefined) return null;
    rows.set(coordinate(ref), structuredClone({ message, thread }));
  }
  const visible = immediate(threads.list(userId));
  if (visible === undefined) return null;
  const list = structuredClone(visible);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([[...rows], list]))
    .digest('hex');
  return {
    fingerprint,
    sourceAt(key) {
      const row = rows.get(key);
      if (!row) throw new Error('Message is outside the published snapshot');
      return { ...row, visible: list };
    },
  };
}

type Lease = {
  readonly id: string;
  readonly refs: ReadonlySet<string>;
  sync?: SyncSnapshot;
  readonly signal: AbortSignal;
  readonly completed: Promise<boolean>;
  readonly verify: () => Promise<boolean>;
  readonly finish: (commit: boolean) => void;
  finishing: boolean;
};

export function createPluginPublishedSnapshot(options: {
  active: AbortSignal;
  ownerUserId: string;
  scope(): Scope | undefined;
  messages: Pick<IMessageStore, 'getById'>;
  threads: Pick<IThreadStore, 'get' | 'list'>;
  fence?: PublishedSnapshotReadFence;
}) {
  const leases = new WeakMap<Scope, Lease>();
  return {
    async beginPublishedSnapshot(input: unknown): Promise<{ snapshotId: string } | null> {
      const scope = options.scope();
      if (!scope || scope.userId !== options.ownerUserId || leases.has(scope)) return null;
      const parsed = references.safeParse(input);
      if (!parsed.success) return null;
      const unique = new Map(parsed.data.map((ref) => [coordinate(ref), ref]));
      const refs = [...unique.values()];
      const deadlineAt = Date.now() + MAX_AGE_MS;
      const signal = AbortSignal.any([
        options.active,
        ...(scope.signal ? [scope.signal] : []),
        AbortSignal.timeout(MAX_AGE_MS),
      ]);
      if (signal.aborted) return null;
      const ready = gate();
      const finish = gate();
      const interrupted = gate();
      const onAbort = () => {
        interrupted.settle(false);
        finish.settle(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const verify = () =>
        Promise.race([
          interrupted.result,
          Promise.resolve()
            .then(() => scope.assertCurrent())
            .then(
              () => !signal.aborted,
              () => false,
            ),
        ]);
      const completed = Promise.resolve()
        .then(async () => {
          if (!(await verify())) return false;
          if (options.fence) {
            return (
              (await options.fence(
                refs,
                scope.userId,
                async () => {
                  ready.settle(true);
                  return finish.result;
                },
                {
                  deadlineAt,
                  signal,
                  assertCurrent() {
                    signal.throwIfAborted();
                    if (Date.now() >= deadlineAt) throw new DOMException('Published snapshot expired', 'TimeoutError');
                  },
                },
              )) === true
            );
          }
          const sync = synchronousSnapshot(refs, scope.userId, options.messages, options.threads);
          if (!sync) return false;
          lease.sync = sync;
          ready.settle(true);
          if (!(await finish.result) || signal.aborted) return false;
          return (
            synchronousSnapshot(refs, scope.userId, options.messages, options.threads)?.fingerprint === sync.fingerprint
          );
        })
        .catch(() => false)
        .finally(() => {
          ready.settle(false);
          lease.sync = undefined;
          if (leases.get(scope) === lease) leases.delete(scope);
          // A successful finisher checks request lifetime once more after validating the snapshot.
          if (!lease.finishing) signal.removeEventListener('abort', onAbort);
        });
      const lease: Lease = {
        id: randomUUID(),
        refs: new Set(unique.keys()),
        signal,
        completed,
        verify,
        finish(commit) {
          finish.settle(commit);
          if (!commit) signal.removeEventListener('abort', onAbort);
        },
        finishing: false,
      };
      leases.set(scope, lease);
      return (await ready.result) && !signal.aborted ? { snapshotId: lease.id } : null;
    },

    async finishPublishedSnapshot(snapshotId: unknown): Promise<boolean> {
      const scope = options.scope();
      if (!scope) return false;
      const lease = leases.get(scope);
      if (!lease || lease.id !== snapshotId || lease.finishing) return false;
      lease.finishing = true;
      try {
        if (!(await lease.verify())) return false;
        lease.finish(true);
        return (await lease.completed) && (await lease.verify());
      } finally {
        lease.finish(false);
      }
    },

    /** Undefined means normal storage reads; null means outside the current witness. */
    sourceFor(reference: PublishedSnapshotCoordinate): Sources | null | undefined {
      const scope = options.scope();
      const lease = scope ? leases.get(scope) : undefined;
      if (!lease) return undefined;
      const key = coordinate(reference);
      if (lease.finishing || lease.signal.aborted || !lease.refs.has(key)) return null;
      return lease.sync?.sourceAt(key);
    },
  };
}
