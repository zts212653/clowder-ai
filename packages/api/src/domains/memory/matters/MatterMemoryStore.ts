import { randomUUID } from 'node:crypto';
import type {
  MatterMutationReceipt,
  MatterPage,
  MatterSourceReference,
  MatterWriteInput,
  MatterWriteRef,
  MatterWriteSnapshot,
  MessageFrom,
} from '@cat-cafe/shared';
import type Database from 'better-sqlite3';
import type { MatterAccessGuard } from './matter-access.js';
import { MatterMemoryError, matterDigest } from './matter-source.js';
import {
  type EntryRow,
  fromRow,
  type MatterRow,
  type RequestRow,
  type StoredMatter,
  type StoredMatterEntry,
  type StoredWriteReceipt,
} from './matter-store-records.js';
import { type MatterWriteContent, normalizeMatterWriteContent } from './matter-write-content.js';
import { matterWriteSnapshot } from './matter-write-snapshot.js';

export type { StoredMatter, StoredMatterEntry } from './matter-store-records.js';

interface RequestHistoryRow {
  outcome: string | null;
  revision: number | null;
  operation: string | null;
  snapshotType: string | null;
  descChangeType: string | null;
  nextEntryId: string | null;
  nextSummary: string | null;
  prevEntryId: string | null;
  prevSummary: string | null;
}

function loadMatterSeedEntryChain(db: Database.Database, matterId: string): ReadonlySet<string> {
  const all = db
    .prepare('SELECT entry_id, superseded_by FROM memory_matter_entries WHERE matter_id = ? ORDER BY rowid ASC')
    .all(matterId) as Array<{ entry_id: string; superseded_by: string | null }>;
  const byId = new Map(all.map((item) => [item.entry_id, item.superseded_by]));
  const chain = new Set<string>();
  let cursor: string | null | undefined = all[0]?.entry_id;
  while (cursor && !chain.has(cursor)) {
    chain.add(cursor);
    cursor = byId.get(cursor);
  }
  return chain;
}

function didRevisionMutateDescription(
  row: RequestHistoryRow,
  expectedRevision: number,
  getSeedChain: () => ReadonlySet<string>,
): boolean {
  if (row.revision !== expectedRevision || row.outcome !== 'applied' || !row.operation) return true;
  if (row.operation === 'append') return false;
  if (row.snapshotType !== 'object' || row.descChangeType !== null) return true;
  if (row.operation === 'edit') return false;
  if (row.operation === 'correct') {
    return row.prevSummary !== row.nextSummary && (!row.prevEntryId || getSeedChain().has(row.prevEntryId));
  }
  if (row.operation === 'retire_entry') {
    return !row.nextEntryId || getSeedChain().has(row.nextEntryId);
  }
  return true;
}

/** Only this store writes canonical matter facts; the service supplies current source admission. */
export class MatterMemoryStore {
  private requestIndexReady = false;
  constructor(private readonly db: Database.Database) {}

  private ensureRequestMatterIndex(): void {
    if (this.requestIndexReady) return;
    const hasTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_matter_requests'").get(),
    );
    if (!hasTable) return;
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_memory_matter_requests_matter ON memory_matter_requests(owner_user_id, matter_id)',
    );
    this.requestIndexReady = true;
  }

  /**
   * Checks whether any mutation in (fromRevision, toRevision] changed the page-level description.
   * Fails closed (returns true) if any intermediate revision lacks auditable V84 request metadata.
   */
  hasDescriptionChangedSince(ownerUserId: string, matterId: string, fromRevision: number, toRevision: number): boolean {
    if (toRevision <= fromRevision) return false;
    this.ensureRequestMatterIndex();
    const rows = this.db
      .prepare(
        `SELECT
           json_extract(result_json, '$.outcome') AS outcome,
           json_extract(result_json, '$.matter.revision') AS revision,
           json_extract(result_json, '$.writeRef.operation') AS operation,
           json_type(result_json, '$.snapshot') AS snapshotType,
           json_type(result_json, '$.snapshot.descriptionChange') AS descChangeType,
           json_extract(result_json, '$.snapshot.entries[0].entryId') AS nextEntryId,
           json_extract(result_json, '$.snapshot.entries[0].summary') AS nextSummary,
           json_extract(result_json, '$.snapshot.previousEntries[0].entryId') AS prevEntryId,
           json_extract(result_json, '$.snapshot.previousEntries[0].summary') AS prevSummary
         FROM memory_matter_requests
         WHERE owner_user_id = ? AND matter_id = ?
           AND json_extract(result_json, '$.matter.revision') > ?
           AND json_extract(result_json, '$.matter.revision') <= ?
         ORDER BY json_extract(result_json, '$.matter.revision') ASC`,
      )
      .all(ownerUserId, matterId, fromRevision, toRevision) as RequestHistoryRow[];

    if (rows.length !== toRevision - fromRevision) return true;
    let seedChain: ReadonlySet<string> | undefined;
    const getSeedChain = () => {
      seedChain ??= loadMatterSeedEntryChain(this.db, matterId);
      return seedChain;
    };
    for (const [index, row] of rows.entries()) {
      if (didRevisionMutateDescription(row, fromRevision + index + 1, getSeedChain)) return true;
    }
    return false;
  }

  get(ownerUserId: string, matterId: string): StoredMatter | null {
    const row = this.db
      .prepare('SELECT * FROM memory_matters WHERE owner_user_id = ? AND matter_id = ?')
      .get(ownerUserId, matterId) as MatterRow | undefined;
    return row ? fromRow(row) : null;
  }
  list(ownerUserId: string, includeRetired = false): StoredMatter[] {
    return (
      this.db
        .prepare(`SELECT * FROM memory_matters WHERE owner_user_id = ?
      ${includeRetired ? '' : "AND status = 'active'"} ORDER BY updated_at DESC, matter_id`)
        .all(ownerUserId) as MatterRow[]
    ).map(fromRow);
  }
  entries(matterId: string): StoredMatterEntry[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM memory_matter_entries WHERE matter_id = ? ORDER BY created_at DESC, rowid DESC, entry_id DESC',
        )
        .all(matterId) as EntryRow[]
    ).map((row) => ({
      entryId: row.entry_id,
      source: JSON.parse(row.source_json) as MatterSourceReference,
      ...(row.summary !== null ? { summary: row.summary } : {}),
      ...(row.summary_author_json ? { summaryAuthor: JSON.parse(row.summary_author_json) as MessageFrom } : {}),
      ...(row.summary_author_role === 'watcher' ? { summaryAuthorRole: 'watcher' as const } : {}),
      recordedAt: row.created_at,
      status: row.status,
      ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
    }));
  }
  retry(ownerUserId: string, actorKey: string, input: MatterWriteInput): MatterMutationReceipt | null {
    const row = this.db
      .prepare('SELECT * FROM memory_matter_requests WHERE owner_user_id = ? AND actor_key = ? AND request_id = ?')
      .get(ownerUserId, actorKey, input.requestId) as RequestRow | undefined;
    if (!row) return null;
    if (row.fingerprint !== matterDigest(input)) throw new MatterMemoryError('request_conflict');
    const { snapshot: _privateSnapshot, ...receipt } = JSON.parse(row.result_json) as StoredWriteReceipt;
    if (this.forgotten(ownerUserId, row.matter_id)) {
      const { entryIds: _deletedEntries, ...rest } = receipt;
      return { ...rest, outcome: 'forgotten' };
    }
    return receipt;
  }
  writeSnapshot(
    ownerUserId: string,
    matterId: string,
    ref: Pick<MatterWriteRef, 'actorKey' | 'requestId'>,
  ): MatterWriteSnapshot | null {
    const row = this.db
      .prepare(
        'SELECT * FROM memory_matter_requests WHERE owner_user_id = ? AND actor_key = ? AND request_id = ? AND matter_id = ?',
      )
      .get(ownerUserId, ref.actorKey, ref.requestId, matterId) as RequestRow | undefined;
    return row ? ((JSON.parse(row.result_json) as StoredWriteReceipt).snapshot ?? null) : null;
  }
  private forgotten(ownerUserId: string, matterId: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM memory_matter_forget_fences WHERE owner_user_id = ? AND matter_id = ?')
        .get(ownerUserId, matterId),
    );
  }

  /** Read-only admission used before an async experiment barrier; write rechecks atomically. */
  assertMutation(
    ownerUserId: string,
    input: MatterWriteInput,
    sources: MatterSourceReference[],
    summary?: string,
  ): void {
    if (input.operation === 'create') return;
    const current = this.get(ownerUserId, input.matterId);
    if (!current) throw new MatterMemoryError('not_available');
    if (current.revision !== input.expectedRevision) throw new MatterMemoryError('stale_revision');
    if (input.operation !== 'correct' && input.operation !== 'retire_entry') return;
    const entry = this.entries(input.matterId).find((row) => row.entryId === input.entryId && row.status === 'active');
    if (!entry) throw new MatterMemoryError('not_available');
    if (input.operation === 'correct') {
      if (!sources[0]) throw new MatterMemoryError('invalid_source');
      if (summary === entry.summary && matterDigest(sources[0]) === matterDigest(entry.source))
        throw new MatterMemoryError('invalid_source', {
          reason: 'unchanged_entry',
          hint: 'The summary and return address are unchanged. Keep the current entry, or change the content or source you intended to correct; no quotation selection is required.',
        });
    }
  }

  write(
    ownerUserId: string,
    actorKey: string,
    input: MatterWriteInput,
    sources: MatterSourceReference[],
    content: MatterWriteContent = normalizeMatterWriteContent(input),
    writer?: MessageFrom,
    accessGuard?: MatterAccessGuard,
    before?: MatterPage,
    writerRole?: 'watcher',
  ): MatterMutationReceipt {
    return this.db
      .transaction(() => {
        const retry = this.retry(ownerUserId, actorKey, input);
        if (retry) return retry;
        this.assertMutation(ownerUserId, input, sources, content.summary);
        const now = Date.now();
        const { matter, entryIds } =
          input.operation === 'create'
            ? this.createMatter(ownerUserId, input, sources, now, content, writer, accessGuard, writerRole)
            : this.applyExistingChange(
                ownerUserId,
                input,
                sources,
                now,
                content.summary,
                writer,
                accessGuard,
                writerRole,
              );
        const receipt: MatterMutationReceipt = {
          outcome: input.operation === 'forget' ? 'forgotten' : 'applied',
          matter: { matterId: matter.matterId, revision: matter.revision, status: matter.status },
          writeRef: { actorKey, requestId: input.requestId, operation: input.operation, revision: matter.revision },
          ...(entryIds.length ? { entryIds: [...new Set(entryIds)] } : {}),
        };
        const stored: StoredWriteReceipt =
          input.operation === 'forget'
            ? receipt
            : {
                ...receipt,
                snapshot: matterWriteSnapshot(
                  input,
                  matter,
                  this.entries(matter.matterId),
                  sources,
                  before,
                  writer,
                  writerRole,
                ),
              };
        this.db
          .prepare('INSERT INTO memory_matter_requests VALUES (?, ?, ?, ?, ?, ?)')
          .run(ownerUserId, actorKey, input.requestId, matterDigest(input), matter.matterId, JSON.stringify(stored));
        return receipt;
      })
      .immediate();
  }

  private createMatter(
    ownerUserId: string,
    input: Extract<MatterWriteInput, { operation: 'create' }>,
    sources: MatterSourceReference[],
    now: number,
    content: MatterWriteContent,
    writer?: MessageFrom,
    accessGuard?: MatterAccessGuard,
    writerRole?: 'watcher',
  ): { matter: StoredMatter; entryIds: string[] } {
    const description = content.initialDescription;
    const matter: StoredMatter = {
      matterId: `matter_${randomUUID()}`,
      ownerUserId,
      accessGuards: accessGuard ? [accessGuard] : [],
      title: input.title,
      description,
      ...(description && writer ? { descriptionAuthor: writer } : {}),
      ...(description && writer && writerRole === 'watcher' ? { descriptionAuthorRole: 'watcher' as const } : {}),
      revision: 1,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(`INSERT INTO memory_matters (matter_id, owner_user_id, title, description, revision, status, created_at, updated_at, description_author_json, description_author_role, access_guards_json)
      VALUES (@matterId, @ownerUserId, @title, @description, @revision, @status, @createdAt, @updatedAt, @descriptionAuthorJson, @descriptionAuthorRole, @accessGuardsJson)`)
      .run({
        ...matter,
        descriptionAuthorJson: matter.descriptionAuthor ? JSON.stringify(matter.descriptionAuthor) : null,
        descriptionAuthorRole: matter.descriptionAuthorRole ?? null,
        accessGuardsJson: JSON.stringify(matter.accessGuards),
      });
    const entryIds = sources.map((source) =>
      this.addEntry(matter.matterId, source, now, content.summary, writer, writerRole),
    );
    // Only the actual seed entry owns the implicit page context. Equal text creates no relationship.
    if (content.descriptionFromEntry && entryIds[0]) {
      matter.descriptionEntryId = entryIds[0];
      this.db
        .prepare('UPDATE memory_matters SET description_entry_id = ? WHERE matter_id = ?')
        .run(matter.descriptionEntryId, matter.matterId);
    }
    return { matter, entryIds };
  }

  private applyExistingChange(
    ownerUserId: string,
    input: Exclude<MatterWriteInput, { operation: 'create' }>,
    sources: MatterSourceReference[],
    now: number,
    summary?: string,
    writer?: MessageFrom,
    accessGuard?: MatterAccessGuard,
    writerRole?: 'watcher',
  ): { matter: StoredMatter; entryIds: string[] } {
    const current = this.get(ownerUserId, input.matterId);
    if (!current) throw new MatterMemoryError('not_available');
    if (current.revision !== input.expectedRevision) throw new MatterMemoryError('stale_revision');
    const matter = { ...current, revision: current.revision + 1, updatedAt: now };
    let entryIds: string[] = [];
    if (
      accessGuard &&
      !matter.accessGuards.some(
        (guard) => guard.threadId === accessGuard.threadId && guard.messageId === accessGuard.messageId,
      )
    )
      matter.accessGuards = [...matter.accessGuards, accessGuard];
    switch (input.operation) {
      case 'forget':
        this.db
          .prepare(
            "UPDATE memory_matter_requests SET result_json = json_remove(result_json, '$.snapshot') WHERE owner_user_id = ? AND matter_id = ?",
          )
          .run(ownerUserId, matter.matterId);
        this.db
          .prepare('INSERT INTO memory_matter_forget_fences VALUES (?, ?, ?)')
          .run(ownerUserId, matter.matterId, now);
        this.db.prepare('DELETE FROM memory_matter_entries WHERE matter_id = ?').run(matter.matterId);
        this.db
          .prepare('DELETE FROM memory_matters WHERE matter_id = ? AND owner_user_id = ?')
          .run(matter.matterId, ownerUserId);
        return { matter, entryIds };
      case 'edit':
        matter.title = input.title;
        if (matter.description !== input.description) {
          matter.description = input.description;
          matter.descriptionAuthor = writer;
          matter.descriptionAuthorRole = writer && writerRole === 'watcher' ? 'watcher' : undefined;
          matter.descriptionEntryId = undefined;
        }
        break;
      case 'retire':
        matter.status = 'retired';
        break;
      case 'append':
        entryIds = sources.map((source) => this.addEntry(matter.matterId, source, now, summary, writer, writerRole));
        break;
      case 'correct':
      case 'retire_entry': {
        const previous = this.replaceOrRetireEntry(
          matter.matterId,
          input,
          sources[0],
          now,
          summary,
          writer,
          writerRole,
        );
        if (matter.descriptionEntryId === previous.entryId) {
          if (input.operation === 'retire_entry' || summary !== previous.summary) {
            const description = input.operation === 'correct' ? (summary ?? '') : '';
            if (description !== matter.description) {
              matter.description = description;
              matter.descriptionAuthor = description ? writer : undefined;
              matter.descriptionAuthorRole = description && writer && writerRole === 'watcher' ? 'watcher' : undefined;
            }
          }
          matter.descriptionEntryId = matter.description ? previous.supersededBy : undefined;
        }
        if (previous.supersededBy) entryIds = [previous.supersededBy];
        break;
      }
    }
    this.db
      .prepare(`UPDATE memory_matters SET title = @title, description = @description, revision = @revision,
      status = @status, updated_at = @updatedAt, description_author_json = @descriptionAuthorJson,
      description_author_role = @descriptionAuthorRole,
      description_entry_id = @descriptionEntryId, access_guards_json = @accessGuardsJson
      WHERE matter_id = @matterId AND owner_user_id = @ownerUserId`)
      .run({
        ...matter,
        descriptionAuthorJson: matter.descriptionAuthor ? JSON.stringify(matter.descriptionAuthor) : null,
        descriptionAuthorRole: matter.descriptionAuthorRole ?? null,
        descriptionEntryId: matter.descriptionEntryId ?? null,
        accessGuardsJson: JSON.stringify(matter.accessGuards),
      });
    return { matter, entryIds };
  }

  private replaceOrRetireEntry(
    matterId: string,
    input: Extract<MatterWriteInput, { operation: 'correct' | 'retire_entry' }>,
    source: MatterSourceReference | undefined,
    now: number,
    summary?: string,
    writer?: MessageFrom,
    writerRole?: 'watcher',
  ): StoredMatterEntry {
    const entry = this.entries(matterId).find(
      (candidate) => candidate.entryId === input.entryId && candidate.status === 'active',
    );
    if (!entry) throw new MatterMemoryError('not_available');
    let replacement: string | null = null;
    if (input.operation === 'correct') {
      if (!source) throw new MatterMemoryError('invalid_source');
      const unchangedSummary = summary === entry.summary;
      if (unchangedSummary && matterDigest(source) === matterDigest(entry.source))
        throw new MatterMemoryError('invalid_source', {
          reason: 'unchanged_entry',
          hint: 'The summary and return address are unchanged. Keep the current entry, or change the content or source you intended to correct; no quotation selection is required.',
        });
      const summaryAuthor = unchangedSummary ? entry.summaryAuthor : writer;
      const summaryAuthorRole = unchangedSummary ? entry.summaryAuthorRole : writerRole;
      replacement = this.addEntry(matterId, source, now, summary, summaryAuthor, summaryAuthorRole);
      if (replacement === entry.entryId)
        throw new MatterMemoryError('invalid_source', {
          reason: 'unchanged_entry',
          hint: 'The summary and return address are unchanged. Keep the current entry, or change the content or source you intended to correct; no quotation selection is required.',
        });
    }
    this.db
      .prepare(
        "UPDATE memory_matter_entries SET status = ?, superseded_by = ?, source_key = 'history:' || entry_id WHERE entry_id = ? AND matter_id = ?",
      )
      .run(replacement ? 'superseded' : 'retired', replacement, entry.entryId, matterId);
    this.promoteReleasedWatcherKey(matterId, entry);
    return { ...entry, ...(replacement ? { supersededBy: replacement } : {}) };
  }

  private promoteReleasedWatcherKey(matterId: string, entry: StoredMatterEntry): void {
    if (!entry.summary || !entry.summaryAuthor || entry.summaryAuthorRole !== 'watcher') return;
    const releasedKey = matterDigest({
      source: entry.source,
      summary: entry.summary,
      writer: entry.summaryAuthor,
      writerRole: 'watcher',
    });
    this.promoteActiveWatcherBackfillEntry(matterId, releasedKey);
  }

  private promoteActiveWatcherBackfillEntry(matterId: string, canonicalKey: string): string | null {
    const holder = this.db
      .prepare('SELECT entry_id, status FROM memory_matter_entries WHERE matter_id = ? AND source_key = ?')
      .get(matterId, canonicalKey) as { entry_id: string; status: string } | undefined;
    if (holder?.status === 'active') return holder.entry_id;
    const candidates = this.db
      .prepare(
        `SELECT entry_id, source_json, summary, summary_author_json
         FROM memory_matter_entries
         WHERE matter_id = ? AND status = 'active' AND summary_author_role = 'watcher' AND source_key LIKE 'watcher-backfill:%'
         ORDER BY entry_id`,
      )
      .all(matterId) as Array<{
      entry_id: string;
      source_json: string;
      summary: string | null;
      summary_author_json: string | null;
    }>;
    for (const candidate of candidates) {
      if (!candidate.summary || !candidate.summary_author_json) continue;
      const candidateKey = matterDigest({
        source: JSON.parse(candidate.source_json) as MatterSourceReference,
        summary: candidate.summary,
        writer: JSON.parse(candidate.summary_author_json) as MessageFrom,
        writerRole: 'watcher',
      });
      if (candidateKey !== canonicalKey) continue;
      if (holder) {
        this.db
          .prepare(
            "UPDATE memory_matter_entries SET source_key = 'history:' || entry_id WHERE entry_id = ? AND matter_id = ?",
          )
          .run(holder.entry_id, matterId);
      }
      this.db
        .prepare('UPDATE memory_matter_entries SET source_key = ? WHERE entry_id = ? AND matter_id = ?')
        .run(canonicalKey, candidate.entry_id, matterId);
      return candidate.entry_id;
    }
    return null;
  }

  private addEntry(
    matterId: string,
    source: MatterSourceReference,
    now: number,
    summary?: string,
    summaryAuthor?: MessageFrom,
    summaryAuthorRole?: 'watcher',
  ): string {
    const role = summary && summaryAuthor && summaryAuthorRole === 'watcher' ? ('watcher' as const) : undefined;
    const key = matterDigest(
      summary ? { source, summary, writer: summaryAuthor, ...(role ? { writerRole: role } : {}) } : source,
    );
    const existing = this.db
      .prepare('SELECT entry_id, status FROM memory_matter_entries WHERE matter_id = ? AND source_key = ?')
      .get(matterId, key) as { entry_id: string; status: string } | undefined;
    if (existing?.status === 'active') return existing.entry_id;
    if (role === 'watcher') {
      const promotedId = this.promoteActiveWatcherBackfillEntry(matterId, key);
      if (promotedId) return promotedId;
    }
    // Old-format inactive rows may still hold their content key. Preserve the occurrence, releasing
    // only its private dedup key so this newly admitted write can create an independent entry.
    if (existing)
      this.db
        .prepare(
          "UPDATE memory_matter_entries SET source_key = 'history:' || entry_id WHERE entry_id = ? AND matter_id = ?",
        )
        .run(existing.entry_id, matterId);
    const entryId = `entry_${randomUUID()}`;
    this.db
      .prepare(`INSERT INTO memory_matter_entries (entry_id, matter_id, source_key, source_json, status, superseded_by, created_at, summary, summary_author_json, summary_author_role)
        VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`)
      .run(
        entryId,
        matterId,
        key,
        JSON.stringify(source),
        now,
        summary ?? null,
        summary && summaryAuthor ? JSON.stringify(summaryAuthor) : null,
        role ?? null,
      );
    return entryId;
  }
}
