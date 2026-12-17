import { realpath, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { SessionRecord } from '@cat-cafe/shared';
import { z } from 'zod';
import { catMayReadSession } from '../../../cats/services/session/session-scope.js';
import { formatEventsChat } from '../../../cats/services/session/TranscriptFormatter.js';
import { TranscriptReader } from '../../../cats/services/session/TranscriptReader.js';
import { resolveThreadAccess } from '../../../cats/services/session/thread-access-policy.js';
import { TranscriptInvocationReader } from '../../../cats/services/session/transcript-index/TranscriptInvocationReader.js';
import type { ISessionChainStore } from '../../../cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../../../cats/services/stores/ports/ThreadStore.js';
import { currentPluginCallContext } from '../../carrier/plugin-call-context.js';

const validPart = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim() && value !== '.' && value !== '..' && !/[\\/:\u0000]/u.test(value));
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const listOptions = z
  .object({
    threadId: validPart,
    limit: z.number().int().min(1).max(50),
    before: z.object({ updatedAt: count, sessionId: validPart }).strict().optional(),
  })
  .strict();
const readOptions = z
  .object({
    threadId: validPart,
    sessionId: validPart,
    revision: z.string().min(1).max(256),
    limit: z.number().int().min(1).max(100),
    cursor: z.object({ eventNo: count }).strict().optional(),
  })
  .strict();

export interface PluginSessionArchiveSource {
  readonly dataDir: string;
  readonly sessions: Pick<ISessionChainStore, 'get' | 'getChainByThread'>;
}

export function allowsSessionArchiveRead(record: { manifest: object; provenance?: { kind: string } }): boolean {
  const { manifest, provenance } = record;
  return provenance?.kind === 'catalog' && 'sessionArchiveRead' in manifest && manifest.sessionArchiveRead === true;
}

function missingFile(error: unknown) {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function fileStamp(path: string) {
  try {
    const actual = await realpath(path);
    if (relative(path, actual) !== '') throw new Error('Archive path escaped its session directory');
    const info = await stat(actual);
    return info.isFile() ? `${info.size}:${info.mtimeMs}:${info.ctimeMs}` : null;
  } catch (error) {
    if (missingFile(error)) return null;
    throw error;
  }
}

function compareSessions(a: { updatedAt: number; id: string }, b: { updatedAt: number; id: string }) {
  return b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
}

export function createPluginSessionArchiveHost({
  source,
  threadStore,
  ownerUserId,
  pluginInstanceId,
  assertActivation,
  activationSignal,
}: {
  source: PluginSessionArchiveSource;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  ownerUserId: string;
  pluginInstanceId: string;
  assertActivation(): void;
  activationSignal: AbortSignal;
}) {
  // Generic archive reads never repair a seal or create a transcript index on disk.
  const reader = new TranscriptReader({ dataDir: source.dataDir });
  const index = new TranscriptInvocationReader(reader, undefined, true);

  async function authorize(threadId: string) {
    assertActivation();
    const caller = currentPluginCallContext(pluginInstanceId);
    const grant = caller?.conversationRead;
    const userId = grant?.userId ?? ownerUserId;
    if (
      caller &&
      (caller.readOnlyOpening || caller.userId !== userId || (grant?.threadId && grant.threadId !== threadId))
    ) {
      return null;
    }
    const member = caller?.catId === 'user' ? undefined : caller?.catId;
    const signals = [activationSignal, AbortSignal.timeout(5_000)];
    if (caller?.signal) signals.push(caller.signal);
    const signal = AbortSignal.any(signals);
    const assertCurrent = async () => {
      signal.throwIfAborted();
      assertActivation();
      await caller?.assertCurrent();
    };
    const canRead = async () => {
      await assertCurrent();
      const thread = await threadStore.get(threadId);
      if (!thread || thread.deletedAt) return false;
      const result = await resolveThreadAccess({
        threadStore,
        thread,
        userId,
        request: { resource: 'transcript', action: 'read' },
      });
      await assertCurrent();
      return result.status === 200;
    };
    return (await canRead()) ? { userId, member, signal, canRead, assertCurrent } : null;
  }

  async function revision(session: SessionRecord) {
    if (!validPart.safeParse(session.catId).success || !validPart.safeParse(session.id).success) return null;
    const root = await realpath(source.dataDir).catch((error: unknown) => {
      if (missingFile(error)) return null;
      throw error;
    });
    if (!root) return null;
    const dir = join(root, 'threads', session.threadId, session.catId, 'sessions', session.id);
    const archived = await fileStamp(join(dir, 'events.jsonl'));
    const pending = await fileStamp(join(dir, '.seal-pending'));
    if (session.status === 'sealed' && archived && !pending) return archived;
    const live = await fileStamp(join(dir, 'events.live.jsonl'));
    return archived || live ? `${archived ?? '-'}|${live ?? '-'}|${pending ?? '-'}` : null;
  }

  return {
    async listSessionArchives(value: unknown) {
      const { threadId, limit, before } = listOptions.parse(value);
      const access = await authorize(threadId);
      if (!access) return [];
      const cursor = before && { updatedAt: before.updatedAt, id: before.sessionId };
      const sessions = (await source.sessions.getChainByThread(threadId, { signal: access.signal }))
        .filter(
          (session) =>
            session.threadId === threadId &&
            session.userId === access.userId &&
            catMayReadSession(access.member, session) &&
            (!cursor || compareSessions(session, cursor) > 0),
        )
        .sort(compareSessions);
      const page = [];
      for (const session of sessions) {
        access.signal.throwIfAborted();
        const current = await revision(session);
        if (!current) continue;
        page.push({
          threadId,
          sessionId: session.id,
          catId: session.catId,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          ...(session.sealedAt === undefined ? {} : { sealedAt: session.sealedAt }),
          status: session.status,
          revision: current,
          scope: session.scopedInvocation
            ? ('scoped' as const)
            : session.sessionPurpose === 'watcher'
              ? ('watcher' as const)
              : ('home' as const),
        });
        if (page.length === limit) break;
      }
      return (await access.canRead()) ? page : [];
    },
    async readSessionArchive(value: unknown) {
      const options = readOptions.parse(value);
      const access = await authorize(options.threadId);
      if (!access) return { status: 'missing' } as const;
      const getSession = async () => {
        const session = await source.sessions.get(options.sessionId);
        return session?.threadId === options.threadId &&
          session.userId === access.userId &&
          catMayReadSession(access.member, session)
          ? session
          : null;
      };
      const session = await getSession();
      if (!session) return { status: 'missing' } as const;
      const current = await revision(session);
      if (current !== options.revision) return { status: current ? 'changed' : 'missing' } as const;
      const page = await index.readEvents(
        session,
        { cursor: options.cursor?.eventNo, limit: options.limit },
        access.signal,
      );
      const latest = await getSession();
      if (!latest || latest.catId !== session.catId || !(await access.canRead())) return { status: 'missing' } as const;
      if ((await revision(latest)) !== current) return { status: 'changed' } as const;
      await access.assertCurrent();
      const events = page.events.flatMap((row) => {
        if (row.threadId !== session.threadId || row.catId !== session.catId || row.sessionId !== session.id) return [];
        const kind = row.event.type;
        if (kind !== 'text' && kind !== 'assistant' && kind !== 'user' && kind !== 'system') return [];
        const rawText = kind === 'text' && typeof row.event.content === 'string' ? row.event.content : undefined;
        const content = rawText ?? formatEventsChat([row])[0]?.content;
        return content === undefined
          ? []
          : [
              {
                kind: kind === 'text' && rawText === undefined ? ('assistant' as const) : kind,
                content,
                t: row.t,
                eventNo: row.eventNo,
                ...(row.invocationId === undefined ? {} : { invocationId: row.invocationId }),
              },
            ];
      });
      return { status: 'ready', events, next: page.nextCursor } as const;
    },
  };
}
