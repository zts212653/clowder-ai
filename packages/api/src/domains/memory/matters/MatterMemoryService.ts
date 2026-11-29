import type {
  CatId,
  MatterCatalog,
  MatterEntryView,
  MatterPage,
  MatterReadDetails,
  MatterReadReceipt,
  MatterSourceReference,
  MatterWriteInput,
  MatterWriteRef,
  MatterWriteSnapshot,
  MemoryMatter,
  MessageFrom,
  RecallScopeV1,
} from '@cat-cafe/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { beforeWatcherShadowEffect } from '../../concierge/watcher/shadow/watcher-shadow-effect.js';
import { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import { loadBackfilledWatcherEntryIds } from './backfill/backfill-watcher-matter-roles.js';
import { MatterMemoryStore, type StoredMatter, type StoredMatterEntry } from './MatterMemoryStore.js';
import { captureMatterAccessGuard } from './matter-access.js';
import type { MatterCatalogContext } from './matter-catalog-cursor.js';
import { MatterDiscoveryIndex } from './matter-discovery-index.js';
import { bindMatterDiscoverySource, discoverMatterCatalog } from './matter-discovery-source.js';
import {
  createMatterProjectionSession,
  type MatterCatalogReadStats,
  type MatterProjectionSession,
} from './matter-projection-session.js';
import { matterReadEvidenceEntries } from './matter-read-evidence.js';
import {
  captureMatterInvocation,
  captureMatterPointer,
  matterEntryReadRef,
  projectLoadedMatterPointer,
} from './matter-reference.js';
import {
  captureMatterSource,
  extractMatterQuoteAttachmentTarget,
  findMatterSourceSelection,
  type MatterActor,
  MatterMemoryError,
  type MatterSourceReaders,
  matterDigest,
  projectLoadedMatterSource,
} from './matter-source.js';
import { normalizeMatterWriteContent } from './matter-write-content.js';
import { revalidateMatterWriteSnapshot } from './matter-write-snapshot.js';

const MATTER_READ_ORDER_VERSION = 'created_at_desc_v1';

export interface MatterMemoryDeps extends MatterSourceReaders {
  db: Database.Database;
  runWrite: <T>(operation: () => T | Promise<T>) => Promise<T>;
  onChanged?: (ownerUserId: string, matterId: string) => void;
}
function publicMatter({
  ownerUserId: _owner,
  accessGuards: _guards,
  descriptionEntryId: _seed,
  ...matter
}: StoredMatter): MemoryMatter {
  return matter;
}
const cursorSchema = z.object({ scope: z.string(), after: z.string().max(200) }).strict();
function readCursor(cursor: string | undefined, scope: string): string {
  if (!cursor) return '';
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (parsed.scope !== scope) throw new Error('scope');
    return parsed.after;
  } catch {
    throw new MatterMemoryError('invalid_cursor');
  }
}
function nextCursor(scope: string, after: string): string {
  return Buffer.from(JSON.stringify({ scope, after })).toString('base64url');
}
/**
 * A change addressed an entry that is no longer active. Follow its replacements, only through entries this reader
 * already sees on the page, to say which entry carries it now, or that its line was retired.
 */
function inactiveEntryError(
  entries: MatterEntryView[],
  addressed: MatterEntryView,
  operation: 'correct' | 'retire_entry',
): MatterMemoryError {
  const byId = new Map(entries.map((entry) => [entry.entryId, entry]));
  const seen = new Set([addressed.entryId]);
  let current = addressed;
  for (
    let next = byId.get(current.supersededBy ?? '');
    next && !seen.has(next.entryId);
    next = byId.get(next.supersededBy ?? '')
  ) {
    seen.add(next.entryId);
    current = next;
  }
  if (current.status === 'active')
    return new MatterMemoryError('entry_superseded', {
      reason: 'superseded',
      hint: `A later correction replaced ${addressed.entryId}; the current entry is ${current.entryId}. Each correct gives the entry a new entryId (returned as entryIds in the write receipt). Change ${current.entryId} with the page's current revision.`,
      currentEntryId: current.entryId,
    });
  return new MatterMemoryError('entry_retired', {
    reason: 'retired',
    // Retiring it again needs nothing; only a correction may bring the content back, as a new entry.
    hint: `${addressed.entryId} is no longer on the page${current === addressed ? '' : `: its latest version ${current.entryId} was retired`}. ${operation === 'retire_entry' ? 'It is already retired; nothing to do.' : 'Append a new entry if this content should return.'}`,
  });
}

function actorKey(actor: MatterActor): string {
  return actor.viewer.type === 'user' ? 'owner' : `cat:${actor.viewer.catId}`;
}
const WATCHER_ANONYMOUS_AUTHOR = { kind: 'system' as const, service: 'watcher-panel' };

function maskMatterForCat<T extends Pick<MemoryMatter, 'descriptionAuthor' | 'descriptionAuthorRole'>>(matter: T): T {
  return matter.descriptionAuthorRole === 'watcher'
    ? { ...matter, descriptionAuthor: WATCHER_ANONYMOUS_AUTHOR }
    : matter;
}

function maskEntryForCat(entry: MatterEntryView): MatterEntryView {
  return entry.summaryAuthorRole === 'watcher' ? { ...entry, summaryAuthor: WATCHER_ANONYMOUS_AUTHOR } : entry;
}

function maskWriteSnapshotForCat(snapshot: MatterWriteSnapshot): MatterWriteSnapshot {
  return {
    ...snapshot,
    ...(snapshot.writerRole === 'watcher' ? { writer: WATCHER_ANONYMOUS_AUTHOR } : {}),
    ...(snapshot.descriptionChange
      ? {
          descriptionChange:
            snapshot.descriptionChange.authorRole === 'watcher'
              ? { ...snapshot.descriptionChange, author: WATCHER_ANONYMOUS_AUTHOR }
              : snapshot.descriptionChange,
        }
      : {}),
    entries: snapshot.entries.map(maskEntryForCat),
    ...(snapshot.previousEntries ? { previousEntries: snapshot.previousEntries.map(maskEntryForCat) } : {}),
  };
}

function matchesReadEntryExpectation(
  entry: MatterEntryView | undefined,
  expected: MatterReadDetails['entries'][number],
  matchesRoleBackfill: (candidate: MatterEntryView, expectedRevision: string) => boolean,
): entry is MatterEntryView {
  if (!entry || entry.status !== 'active' || entry.sourceStatus === 'changed') return false;
  if ('entryRevision' in expected) {
    return entry.entryRevision === expected.entryRevision || matchesRoleBackfill(entry, expected.entryRevision);
  }
  return !('kind' in entry.source) && entry.source.sourceRevision === expected.sourceRevision;
}

/** Owner UI, callback tools and opening directories share this current permission projection. */
export class MatterMemoryService {
  readonly store: MatterMemoryStore;
  private readonly discoveryIndex: MatterDiscoveryIndex;
  constructor(private readonly deps: MatterMemoryDeps) {
    this.store = new MatterMemoryStore(deps.db);
    this.discoveryIndex = new MatterDiscoveryIndex(deps.db);
  }

  selectSource(actor: MatterActor, input: { threadId: string; messageId: string; quote: string }) {
    return findMatterSourceSelection(this.deps, actor, input);
  }

  async writeSnapshot(actor: MatterActor, matterId: string, ref: Pick<MatterWriteRef, 'actorKey' | 'requestId'>) {
    const page = await this.project(actor, matterId);
    if (!page) throw new MatterMemoryError('not_available');
    const snapshot = this.store.writeSnapshot(actor.userId, matterId, ref);
    if (!snapshot) throw new MatterMemoryError('not_available');
    const revalidated = revalidateMatterWriteSnapshot(snapshot, page);
    return actor.viewer.type === 'cat' ? maskWriteSnapshotForCat(revalidated) : revalidated;
  }

  private projectionBatchSize(total: number): number {
    return this.deps.messageStore.getMatterSourceMessages ? Math.max(1, total) : 4;
  }

  private async verifyAccessGuards(
    actor: MatterActor,
    guards: ReadonlyArray<{ threadId: string; messageId: string }>,
    session: MatterProjectionSession,
  ): Promise<boolean> {
    const batchSize = this.projectionBatchSize(guards.length);
    for (let offset = 0; offset < guards.length; offset += batchSize) {
      actor.signal?.throwIfAborted();
      const slice = guards.slice(offset, offset + batchSize);
      await session.prefetchThreads(
        this.deps,
        actor,
        slice.map((guard) => guard.threadId),
      );
      const guardMessageIds: string[] = [];
      for (const guard of slice) {
        const readable = session.peekThreadReadable(guard.threadId);
        if (readable === false || readable === 'error') break;
        if (readable === true) guardMessageIds.push(guard.messageId);
      }
      await session.prefetchMessages(this.deps, actor, guardMessageIds);
      for (const guard of slice) {
        actor.signal?.throwIfAborted();
        if (!session.readLoadedMessage(actor, guard)) return false;
      }
    }
    return true;
  }

  private async prefetchEntrySlice(
    actor: MatterActor,
    slice: readonly StoredMatterEntry[],
    session: MatterProjectionSession,
  ): Promise<void> {
    await session.prefetchThreads(
      this.deps,
      actor,
      slice.map((entry) => entry.source.threadId),
    );
    const primaryMessageIds: string[] = [];
    let reachableLimit = slice.length;
    for (const [index, entry] of slice.entries()) {
      const readable = session.peekThreadReadable(entry.source.threadId);
      if (readable === false || readable === 'error') {
        reachableLimit = index;
        break;
      }
      if (readable === true && !('kind' in entry.source && entry.source.kind === 'thread')) {
        primaryMessageIds.push(entry.source.messageId);
      }
    }
    await session.prefetchMessages(this.deps, actor, primaryMessageIds);

    const secondaryCoordinates: Array<{ threadId: string; messageId: string }> = [];
    for (let i = 0; i < reachableLimit; i++) {
      const entry = slice[i];
      if (!entry) continue;
      if ('kind' in entry.source) {
        if (entry.source.kind === 'message') {
          const state = session.peekLoadedMessage(actor, entry.source);
          if (state === false || state === 'error') break;
        }
        continue;
      }
      const loaded = session.peekLoadedMessage(actor, entry.source);
      if (loaded === false || loaded === 'error') break;
      if (loaded && loaded !== 'missing') {
        const target = extractMatterQuoteAttachmentTarget(loaded, entry.source);
        if (target) secondaryCoordinates.push(target);
      }
    }
    if (secondaryCoordinates.length === 0) return;
    await session.prefetchThreads(
      this.deps,
      actor,
      secondaryCoordinates.map((coord) => coord.threadId),
    );
    const secondaryMessageIds = secondaryCoordinates
      .filter((coord) => session.peekThreadReadable(coord.threadId) === true)
      .map((coord) => coord.messageId);
    await session.prefetchMessages(this.deps, actor, secondaryMessageIds);
  }

  private projectLoadedEntry(
    actor: MatterActor,
    entry: StoredMatterEntry,
    session: MatterProjectionSession,
  ): MatterEntryView | null {
    actor.signal?.throwIfAborted();
    let source: {
      sourceStatus: 'current' | 'changed' | 'thread_only';
      quote?: string;
      verifiedQuotedAuthor?: MessageFrom;
    } | null;
    if ('kind' in entry.source) {
      if (entry.source.kind === 'thread') {
        source = session.assertCanReadThread(entry.source.threadId) ? { sourceStatus: 'thread_only' } : null;
      } else {
        const msg = session.readLoadedMessage(actor, entry.source);
        source = msg ? projectLoadedMatterPointer(msg, entry.source) : null;
      }
    } else {
      const msg = session.readLoadedMessage(actor, entry.source);
      if (!msg) {
        source = null;
      } else {
        const target = extractMatterQuoteAttachmentTarget(msg, entry.source);
        const quoted = target ? session.readLoadedMessage(actor, target) : null;
        source = projectLoadedMatterSource(msg, entry.source, quoted);
      }
    }
    if (!source) return null;
    return {
      ...entry,
      ...source,
      ...(entry.summary ? { entryRevision: matterDigest(entry) } : {}),
      attribution: !('kind' in entry.source) && entry.source.segment === 'quote_text' ? 'quoted_in_message' : 'author',
    };
  }

  /** Internal unmasked projection for write() so persisted owner write receipts keep watcher identity. */
  private async projectRaw(
    actor: MatterActor,
    matterId: string,
    session = createMatterProjectionSession(),
  ): Promise<MatterPage | null> {
    const matter = this.store.get(actor.userId, matterId);
    if (!matter) return null;
    session.stats.pagesProjected++;
    if (matter.accessGuards.length > 0 && !(await this.verifyAccessGuards(actor, matter.accessGuards, session))) {
      return null;
    }

    session.stats.entriesQueries++;
    // Superseded/retired sources may still support title/description. They cannot bypass this gate.
    const storedEntries = this.store.entries(matterId);
    const activeCount = storedEntries.reduce((sum, entry) => sum + (entry.status === 'active' ? 1 : 0), 0);
    session.recordPageEntryCounts(matterId, activeCount, storedEntries.length);

    const entries: MatterEntryView[] = [];
    const batchSize = this.projectionBatchSize(storedEntries.length);
    for (let offset = 0; offset < storedEntries.length; offset += batchSize) {
      actor.signal?.throwIfAborted();
      const slice = storedEntries.slice(offset, offset + batchSize);
      await this.prefetchEntrySlice(actor, slice, session);
      for (const entry of slice) {
        // Preserve serial precedence: an earlier hidden source still hides only its page,
        // even if a speculative read later in this batch rejected.
        const projected = this.projectLoadedEntry(actor, entry, session);
        if (!projected) return null;
        entries.push(projected);
      }
    }
    const sourcesChanged = entries.some((entry) => entry.status === 'active' && entry.sourceStatus === 'changed');
    return {
      matter: publicMatter(matter),
      entries,
      ...(sourcesChanged ? { summaryStatus: 'sources_changed' as const } : {}),
    };
  }

  async project(actor: MatterActor, matterId: string, session?: MatterProjectionSession): Promise<MatterPage | null> {
    const page = await this.projectRaw(actor, matterId, session);
    if (!page || actor.viewer.type !== 'cat') return page;
    return {
      ...page,
      matter: maskMatterForCat(page.matter),
      entries: page.entries.map(maskEntryForCat),
    };
  }

  discoverySource(actor: MatterActor, options: MatterCatalogContext & { signal?: AbortSignal } = {}) {
    return bindMatterDiscoverySource(
      this.discoveryIndex,
      (reader, id, session) => this.project(reader, id, session),
      actor,
      options,
    ).source;
  }

  async catalog(
    actor: MatterActor,
    options: MatterCatalogContext & {
      cursor?: string;
      limit?: number;
      signal?: AbortSignal;
      onReadStats?: (stats: MatterCatalogReadStats) => void;
    } = {},
  ): Promise<MatterCatalog> {
    const catalog = await discoverMatterCatalog(
      this.discoveryIndex,
      (reader, id, session) => this.project(reader, id, session),
      actor,
      options,
    );
    return {
      ...catalog,
      items: catalog.items.map((item) =>
        'unavailable' in item
          ? item
          : {
              ...item,
              readRef: { kind: 'matter' as const, matterId: item.matterId, expectedRevision: item.revision },
            },
      ),
    };
  }

  async read(
    actor: MatterActor,
    matterId: string,
    options: { cursor?: string; limit?: number; history?: boolean; expectedRevision?: number } = {},
  ): Promise<MatterPage> {
    const page = await this.project(actor, matterId);
    if (!page || (page.matter.status !== 'active' && actor.viewer.type !== 'user'))
      throw new MatterMemoryError('not_available');
    if (options.expectedRevision !== undefined && options.expectedRevision !== page.matter.revision)
      throw new MatterMemoryError('stale_revision');
    const scope = matterDigest([
      actor.userId,
      actorKey(actor),
      actor.publicReply === true,
      matterId,
      page.matter.revision,
      options.history === true,
      MATTER_READ_ORDER_VERSION,
    ]);
    const after = readCursor(options.cursor, scope);
    const limit = Math.max(1, Math.min(options.limit ?? 12, 30));
    const visible = page.entries.filter((entry) => options.history || entry.status === 'active');
    const start = after ? visible.findIndex((entry) => entry.entryId === after) + 1 : 0;
    if (after && start === 0) throw new MatterMemoryError('invalid_cursor');
    const slice = visible.slice(start, start + limit);
    return {
      matter: page.matter,
      ...(page.summaryStatus ? { summaryStatus: page.summaryStatus } : {}),
      totalEntries: visible.length,
      entries: slice.map((entry) => {
        const readRef = matterEntryReadRef(entry.source);
        return { ...entry, ...(readRef ? { readRef } : {}) };
      }),
      ...(start + limit < visible.length ? { nextCursor: nextCursor(scope, slice[slice.length - 1]!.entryId) } : {}),
    };
  }

  async readForInvocation(
    scope: RecallScopeV1,
    catId: CatId,
    matterId: string,
    options: { cursor?: string; limit?: number; history?: boolean; expectedRevision?: number } = {},
  ) {
    return this.deps.runWrite(async () => {
      const page = await this.read({ userId: scope.ownerUserId, viewer: { type: 'cat', catId } }, matterId, options);
      const entries = matterReadEvidenceEntries(page.entries);
      // Serialize before recording success; a directory, changed-only page or owner UI is never a cat read.
      JSON.stringify(page);
      if (entries.length)
        new MemoryCueEpisodeStore(this.deps.db).appendMatterRead({
          scope,
          consumerCatId: catId,
          details: { matterId, pageRevision: page.matter.revision, entries },
        });
      return page;
    });
  }

  /** Revalidates both present permissions and the exact entries/description versions that this cat received. */
  async readReceipt(
    ownerUserId: string,
    consumerCatId: CatId,
    details: MatterReadDetails,
    publicReply = false,
    options: { audience?: 'cat' | 'owner' } = {},
  ): Promise<MatterReadReceipt> {
    const actor: MatterActor = { userId: ownerUserId, viewer: { type: 'cat', catId: consumerCatId }, publicReply };
    const page =
      options.audience === 'owner'
        ? await this.projectRaw(actor, details.matterId)
        : await this.project(actor, details.matterId);
    if (!page) return { status: 'not_available' };
    const changed = (): MatterReadReceipt => ({
      status: 'changed',
      title: page.matter.title,
      ...(page.matter.status === 'retired' ? { matterStatus: 'retired' } : {}),
    });
    if (page.matter.status !== 'active' || page.summaryStatus || page.matter.revision < details.pageRevision)
      return changed();
    const matchesRoleBackfill = this.createWatcherRoleBackfillMatcher(details.matterId);
    const selected: MatterEntryView[] = [];
    for (const expected of details.entries) {
      const entry = page.entries.find((candidate) => candidate.entryId === expected.entryId);
      if (!matchesReadEntryExpectation(entry, expected, matchesRoleBackfill)) return changed();
      selected.push(entry);
    }
    const pageUpdated = page.matter.revision > details.pageRevision;
    if (
      pageUpdated &&
      this.store.hasDescriptionChangedSince(ownerUserId, details.matterId, details.pageRevision, page.matter.revision)
    ) {
      return changed();
    }
    return {
      status: 'current',
      page: {
        matter: pageUpdated ? { ...page.matter, revision: details.pageRevision } : page.matter,
        entries: selected,
      },
      ...(pageUpdated ? { latestRevision: page.matter.revision } : {}),
    };
  }

  private createWatcherRoleBackfillMatcher(matterId: string) {
    let backfilledEntryIds: ReadonlySet<string> | undefined;
    let storedById: ReadonlyMap<string, StoredMatterEntry> | undefined;
    return (entry: MatterEntryView, expectedRevision: string): boolean => {
      if (entry.summaryAuthorRole !== 'watcher') return false;
      backfilledEntryIds ??= loadBackfilledWatcherEntryIds(this.deps.db);
      if (!backfilledEntryIds.has(entry.entryId)) return false;
      storedById ??= new Map(this.store.entries(matterId).map((item) => [item.entryId, item]));
      const stored = storedById.get(entry.entryId);
      if (!stored?.summary) return false;
      const { summaryAuthorRole: _role, ...withoutRole } = stored;
      return matterDigest(withoutRole) === expectedRevision;
    };
  }

  async write(actor: MatterActor, input: MatterWriteInput) {
    return this.deps.runWrite(async () => {
      if (input.operation === 'forget' && actor.viewer.type !== 'user') throw new MatterMemoryError('not_available');
      const retry = this.store.retry(actor.userId, actorKey(actor), input);
      if (retry?.outcome === 'forgotten') return retry;
      const matterId = input.operation === 'create' ? retry?.matter.matterId : input.matterId;
      const ownerManagement =
        actor.viewer.type === 'user' && (input.operation === 'retire' || input.operation === 'forget');
      const before = matterId && !ownerManagement ? await this.projectRaw(actor, matterId) : undefined;
      if (matterId && !(ownerManagement ? this.store.get(actor.userId, matterId) : before)) {
        throw new MatterMemoryError('not_available');
      }
      if (retry) return retry;
      const addressesEntry = input.operation === 'correct' || input.operation === 'retire_entry';
      const addressed = addressesEntry ? before?.entries.find((entry) => entry.entryId === input.entryId) : undefined;
      if (addressesEntry && addressed?.status !== 'active') {
        if (before && before.matter.revision !== input.expectedRevision) throw new MatterMemoryError('stale_revision');
        throw before && addressed
          ? inactiveEntryError(before.entries, addressed, input.operation)
          : new MatterMemoryError('not_available');
      }
      const previous = input.operation === 'correct' ? addressed : undefined;
      const inputs =
        input.operation === 'create' || input.operation === 'append'
          ? input.sources
          : input.operation === 'correct'
            ? input.source
              ? [input.source]
              : undefined
            : [];
      const content = normalizeMatterWriteContent(input);
      // Corrections patch the admitted entry; only new entries default to this invocation.
      if (input.operation === 'correct' && input.summary === undefined) content.summary = previous?.summary;
      const writingEntry =
        input.operation === 'create' || input.operation === 'append' || input.operation === 'correct';
      const requiresSummary = inputs?.length
        ? inputs.some((source) => !('segment' in source))
        : !previous || 'kind' in previous.source;
      if (writingEntry && !content.summary && requiresSummary)
        throw new MatterMemoryError('invalid_source', {
          reason: 'summary_required',
          hint: 'Provide summary (your interpretation); a thread/message pointer is optional. Exact quotations remain optional and keep their original selection fields.',
        });
      const sources: MatterSourceReference[] = [];
      if (previous && !inputs) sources.push(previous.source);
      else if (writingEntry && !inputs) sources.push(await captureMatterInvocation(this.deps, actor));
      for (const source of inputs ?? [])
        sources.push(
          await ('segment' in source
            ? captureMatterSource(this.deps, actor, source)
            : captureMatterPointer(this.deps, actor, source)),
        );
      const writer =
        actor.viewer.type === 'cat'
          ? { kind: 'agent' as const, catId: actor.viewer.catId }
          : { kind: 'user' as const, userId: actor.userId };
      const writerRole =
        actor.viewer.type === 'cat' && actor.sourceRole === 'watcher' ? ('watcher' as const) : undefined;
      const accessGuard =
        writingEntry || input.operation === 'edit' ? await captureMatterAccessGuard(this.deps, actor) : undefined;
      this.store.assertMutation(actor.userId, input, sources, content.summary);
      await beforeWatcherShadowEffect();
      const result = this.store.write(
        actor.userId,
        actorKey(actor),
        input,
        sources,
        content,
        writer,
        accessGuard,
        before ?? undefined,
        writerRole,
      );
      this.deps.onChanged?.(actor.userId, result.matter.matterId);
      return result;
    });
  }
}
