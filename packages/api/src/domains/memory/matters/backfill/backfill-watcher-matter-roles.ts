import { readFile } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import { matterDigest } from '../matter-source.js';
import type { StoredWriteReceipt } from '../matter-store-records.js';
import { isRecord } from './backfill-watcher-matter-parser.js';
import { findHardVerifiedWatcherMatterRequests } from './backfill-watcher-matter-transcripts.js';
import type {
  ApprovedWatcherBackfillRequest,
  BackfilledDescriptionRecord,
  BackfilledEntryRecord,
  BackfillWatcherMatterRolesDeps,
  BackfillWatcherMatterRolesResult,
  PlannedWatcherBackfillRequest,
  PlanWatcherMatterBackfillDeps,
  VerifiedWatcherRequestProof,
  WatcherBackfillCandidateMeta,
  WatcherBackfillIncompleteReason,
  WatcherBackfillMissingSession,
  WatcherMatterBackfillManifest,
  WatcherMatterBackfillPlan,
} from './backfill-watcher-matter-types.js';

export type {
  ApprovedWatcherBackfillRequest,
  BackfilledDescriptionRecord,
  BackfilledEntryRecord,
  BackfillLogger,
  BackfillWatcherMatterRolesDeps,
  BackfillWatcherMatterRolesResult,
  PlannedWatcherBackfillRequest,
  PlanWatcherMatterBackfillDeps,
  VerifiedWatcherRequestProof,
  WatcherBackfillExecutionLookup,
  WatcherBackfillIncompleteReason,
  WatcherBackfillMissingSession,
  WatcherBackfillPanelLedger,
  WatcherBackfillSessionLookup,
  WatcherMatterBackfillManifest,
  WatcherMatterBackfillPlan,
} from './backfill-watcher-matter-types.js';

export const WATCHER_MATTER_ROLE_BACKFILL_ID = 'watcher-matter-author-roles-v1';
const ENTRY_CREATING_OPERATIONS = new Set(['create', 'append', 'correct']);

interface RawRequestRow {
  actor_key: string;
  request_id: string;
  matter_id: string;
  result_json: string;
}

interface RawEntryRow {
  entry_id: string;
  matter_id: string;
  source_key: string;
  source_json: string;
  status: string;
  superseded_by: string | null;
  created_at: number;
  summary: string | null;
  summary_author_json: string | null;
  summary_author_role: string | null;
}

interface RawMatterRow {
  matter_id: string;
  revision: number;
  description: string;
  description_author_json: string | null;
  description_author_role: string | null;
  description_entry_id: string | null;
}

interface ParsedRequestRecord {
  key: string;
  actorKey: string;
  catId: string;
  requestId: string;
  matterId: string;
  operation: string;
  revision: number;
  recordedAt: number;
  entryIds: string[];
  authoredEntryIds: string[];
  entrySummaries: string[];
  entrySummaryById: ReadonlyMap<string, string | undefined>;
  replacementSummary?: string;
  retiredEntryId?: string;
  previousEntryId?: string;
  previousSummary?: string;
  descriptionAfter?: string;
}

interface DescriptionReplayState {
  description: string;
  descriptionEntryId: string | undefined;
  owner: ParsedRequestRecord | null;
}

interface PersistedAuditSummary {
  status: 'completed' | 'incomplete';
  incompleteReason?: WatcherBackfillIncompleteReason;
  missingSessions?: WatcherBackfillMissingSession[];
  scannedRequests: number;
  verifiedWatcherRequests: number;
  appliedApprovals?: ApprovedWatcherBackfillRequest[];
  entriesUpdated: BackfilledEntryRecord[];
  descriptionsUpdated: BackfilledDescriptionRecord[];
}

function parseAgentCatId(authorJson: string | null): string | null {
  if (!authorJson) return null;
  try {
    const parsed = JSON.parse(authorJson) as { kind?: unknown; catId?: unknown };
    return parsed.kind === 'agent' && typeof parsed.catId === 'string' ? parsed.catId : null;
  } catch {
    return null;
  }
}

function parseStoredReceipt(resultJson: string): StoredWriteReceipt | null {
  try {
    const parsed = JSON.parse(resultJson) as StoredWriteReceipt;
    return parsed.outcome === 'applied' && parsed.snapshot ? parsed : null;
  } catch {
    return null;
  }
}

function summarizeSnapshotEntries(
  operation: string,
  entries: NonNullable<NonNullable<StoredWriteReceipt['snapshot']>['entries']>,
  previousSummary: string | undefined,
): {
  entryIds: string[];
  authoredEntryIds: string[];
  entrySummaries: string[];
  entrySummaryById: Map<string, string | undefined>;
} {
  const entryIds = entries.map((entry) => entry.entryId).filter(Boolean);
  // A source-only `correct` keeps the previous summary verbatim and inherits its original summary author.
  const authoredEntryIds =
    operation === 'correct'
      ? entries.filter((entry) => entry.entryId && entry.summary !== previousSummary).map((entry) => entry.entryId)
      : entryIds;
  const entrySummaries = entries
    .map((entry) => entry.summary)
    .filter((summary): summary is string => typeof summary === 'string' && summary.length > 0);
  const entrySummaryById = new Map<string, string | undefined>();
  for (const entry of entries) {
    if (entry.entryId) entrySummaryById.set(entry.entryId, entry.summary);
  }
  return { entryIds, authoredEntryIds, entrySummaries, entrySummaryById };
}

function extractRequestOptionals(
  operation: string,
  snap: NonNullable<StoredWriteReceipt['snapshot']>,
  entries: NonNullable<NonNullable<StoredWriteReceipt['snapshot']>['entries']>,
  previous: NonNullable<NonNullable<StoredWriteReceipt['snapshot']>['previousEntries']>[number] | undefined,
): Pick<
  ParsedRequestRecord,
  'replacementSummary' | 'retiredEntryId' | 'previousEntryId' | 'previousSummary' | 'descriptionAfter'
> {
  const replacementSummary = operation === 'correct' ? entries[0]?.summary : undefined;
  const retiredEntryId = operation === 'retire_entry' ? snap.entries?.[0]?.entryId : undefined;
  return {
    ...(replacementSummary !== undefined ? { replacementSummary } : {}),
    ...(retiredEntryId ? { retiredEntryId } : {}),
    ...(previous?.entryId ? { previousEntryId: previous.entryId } : {}),
    ...(previous?.summary !== undefined ? { previousSummary: previous.summary } : {}),
    ...(snap.descriptionChange ? { descriptionAfter: snap.descriptionChange.after } : {}),
  };
}

function parseRequestRow(row: RawRequestRow): ParsedRequestRecord | null {
  const receipt = parseStoredReceipt(row.result_json);
  const snap = receipt?.snapshot;
  if (!receipt || !snap) return null;
  const operation = snap.operation ?? receipt.writeRef?.operation ?? '';
  const entries = ENTRY_CREATING_OPERATIONS.has(operation) ? (snap.entries ?? []) : [];
  const previous = operation === 'correct' ? snap.previousEntries?.[0] : undefined;
  const { entryIds, authoredEntryIds, entrySummaries, entrySummaryById } = summarizeSnapshotEntries(
    operation,
    entries,
    previous?.summary,
  );
  return {
    key: `${row.actor_key}\0${row.request_id}`,
    actorKey: row.actor_key,
    catId: row.actor_key.startsWith('cat:') ? row.actor_key.slice('cat:'.length) : '',
    requestId: row.request_id,
    matterId: row.matter_id,
    operation,
    revision: snap.matter?.revision ?? receipt.writeRef?.revision ?? 0,
    recordedAt: typeof snap.recordedAt === 'number' ? snap.recordedAt : 0,
    entryIds,
    authoredEntryIds,
    entrySummaries,
    entrySummaryById,
    ...extractRequestOptionals(operation, snap, entries, previous),
  };
}

function loadParsedRequests(db: Database.Database, ownerUserId: string): ParsedRequestRecord[] {
  const rows = db
    .prepare('SELECT actor_key, request_id, matter_id, result_json FROM memory_matter_requests WHERE owner_user_id = ?')
    .all(ownerUserId) as RawRequestRow[];
  return rows.map(parseRequestRow).filter((item): item is ParsedRequestRecord => item !== null);
}

function indexFirstEntryRevision(allRequests: readonly ParsedRequestRecord[]): Map<string, number> {
  const firstRev = new Map<string, number>();
  for (const req of allRequests) {
    if (!ENTRY_CREATING_OPERATIONS.has(req.operation)) continue;
    for (const entryId of req.entryIds) {
      const prior = firstRev.get(entryId);
      if (prior === undefined || req.revision < prior) firstRev.set(entryId, req.revision);
    }
  }
  return firstRev;
}

function entryMatchesRequestCandidate(
  entry: RawEntryRow | undefined,
  req: ParsedRequestRecord,
  firstEntryRevision: ReadonlyMap<string, number>,
): boolean {
  if (!req.catId || !entry || entry.matter_id !== req.matterId || entry.summary_author_role !== null || !entry.summary)
    return false;
  // Require this request to be the entry's creating revision (not a same-ms deduped reuse of an older entry).
  if (firstEntryRevision.get(entry.entry_id) !== req.revision) return false;
  if (req.recordedAt > 0 && entry.created_at !== req.recordedAt) return false;
  return parseAgentCatId(entry.summary_author_json) === req.catId;
}

function stepCorrectDescriptionState(state: DescriptionReplayState, req: ParsedRequestRecord): DescriptionReplayState {
  // Only correcting the entry currently linked as `description_entry_id` can update `matter.description`.
  if (!state.descriptionEntryId || req.previousEntryId !== state.descriptionEntryId) return state;
  let description = state.description;
  let owner = state.owner;
  if (req.replacementSummary !== req.previousSummary) {
    const nextDescription = req.replacementSummary ?? '';
    if (nextDescription !== description) {
      description = nextDescription;
      owner = nextDescription ? req : null;
    }
  }
  return {
    description,
    descriptionEntryId: description ? req.entryIds[0] : undefined,
    owner,
  };
}

function stepDescriptionState(state: DescriptionReplayState, req: ParsedRequestRecord): DescriptionReplayState {
  if (req.operation === 'edit') {
    if (req.descriptionAfter === undefined) return state;
    return {
      description: req.descriptionAfter,
      descriptionEntryId: undefined,
      owner: req.descriptionAfter ? req : null,
    };
  }
  if (req.operation === 'retire_entry') {
    if (!state.descriptionEntryId || req.retiredEntryId !== state.descriptionEntryId) return state;
    return { description: '', descriptionEntryId: undefined, owner: null };
  }
  return req.operation === 'correct' ? stepCorrectDescriptionState(state, req) : state;
}

function sliceContiguousToRevision(
  sorted: readonly ParsedRequestRecord[],
  startIndex: number,
  targetRevision: number,
): ParsedRequestRecord[] | null {
  if (startIndex < 0 || startIndex >= sorted.length) return null;
  const startRev = sorted[startIndex].revision;
  if (startRev <= 0 || targetRevision < startRev) return null;
  const slice: ParsedRequestRecord[] = [];
  let expected = startRev;
  for (let i = startIndex; i < sorted.length; i += 1) {
    const req = sorted[i];
    if (req.revision !== expected) return null;
    slice.push(req);
    expected += 1;
  }
  return expected - 1 === targetRevision ? slice : null;
}

function replayDescriptionFromInitial(
  initial: DescriptionReplayState,
  subsequent: readonly ParsedRequestRecord[],
): DescriptionReplayState {
  let state = initial;
  for (const req of subsequent) state = stepDescriptionState(state, req);
  return state;
}

function buildCreateDescriptionHypotheses(createReq: ParsedRequestRecord): DescriptionReplayState[] {
  const initialDesc = createReq.descriptionAfter ?? '';
  const initialOwner = initialDesc ? createReq : null;
  const hypotheses: DescriptionReplayState[] = [
    { description: initialDesc, descriptionEntryId: undefined, owner: initialOwner },
  ];
  if (initialDesc.length === 0) return hypotheses;
  const trimmedDesc = initialDesc.trim();
  for (const entryId of createReq.entryIds) {
    if ((createReq.entrySummaryById.get(entryId) ?? '') === trimmedDesc) {
      hypotheses.push({ description: initialDesc, descriptionEntryId: entryId, owner: initialOwner });
    }
  }
  return hypotheses;
}

function resolveFullHistoryDescriptionOwner(
  matter: RawMatterRow,
  fullSlice: readonly ParsedRequestRecord[],
): ParsedRequestRecord | null {
  const hypotheses = buildCreateDescriptionHypotheses(fullSlice[0]);
  const subsequent = fullSlice.slice(1);
  const matchingOwners = new Map<string, ParsedRequestRecord | null>();
  for (const initial of hypotheses) {
    const final = replayDescriptionFromInitial(initial, subsequent);
    if (
      final.description === matter.description &&
      (final.descriptionEntryId ?? null) === matter.description_entry_id
    ) {
      matchingOwners.set(final.owner?.key ?? '', final.owner);
    }
  }
  if (matchingOwners.size !== 1) return null;
  return [...matchingOwners.values()][0] ?? null;
}

function resolveLegacyEditDescriptionOwner(
  matter: RawMatterRow,
  sorted: readonly ParsedRequestRecord[],
): ParsedRequestRecord | null {
  // Pre-snapshot legacy matters: deterministic only from a contiguous latest description-changing `edit` onward.
  if (matter.description_entry_id !== null) return null;
  let lastEditIdx = -1;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i].operation === 'edit' && sorted[i].descriptionAfter !== undefined) {
      lastEditIdx = i;
      break;
    }
  }
  const editSlice = lastEditIdx >= 0 ? sliceContiguousToRevision(sorted, lastEditIdx, matter.revision) : null;
  if (!editSlice) return null;
  const editReq = editSlice[0];
  const initialDesc = editReq.descriptionAfter ?? '';
  const final = replayDescriptionFromInitial(
    { description: initialDesc, descriptionEntryId: undefined, owner: initialDesc ? editReq : null },
    editSlice.slice(1),
  );
  if (final.description !== matter.description || final.descriptionEntryId !== undefined) return null;
  return final.owner;
}

function resolveDescriptionOwnerRequest(
  matter: RawMatterRow,
  matterRequests: readonly ParsedRequestRecord[],
): ParsedRequestRecord | null {
  if (matter.description.length === 0 || matterRequests.length === 0) return null;
  const sorted = [...matterRequests].sort((a, b) => a.revision - b.revision);
  const fullSlice =
    sorted[0]?.revision === 1 && sorted[0].operation === 'create'
      ? sliceContiguousToRevision(sorted, 0, matter.revision)
      : null;
  return fullSlice
    ? resolveFullHistoryDescriptionOwner(matter, fullSlice)
    : resolveLegacyEditDescriptionOwner(matter, sorted);
}

function matterMatchesDescriptionCandidate(
  matter: RawMatterRow,
  req: ParsedRequestRecord,
  descriptionOwnerByMatter: ReadonlyMap<string, ParsedRequestRecord | null>,
): boolean {
  if (!req.catId || matter.description_author_role !== null || matter.description.length === 0) return false;
  if (parseAgentCatId(matter.description_author_json) !== req.catId) return false;
  return descriptionOwnerByMatter.get(matter.matter_id)?.key === req.key;
}

function collectCandidateScope(
  db: Database.Database,
  ownerUserId: string,
  allRequests: readonly ParsedRequestRecord[],
  firstEntryRevision: ReadonlyMap<string, number>,
): { candidates: Map<string, WatcherBackfillCandidateMeta>; candidateCatIds: Set<string>; minRecordedAt: number } {
  const entryRows = new Map(
    (
      db
        .prepare(
          `SELECT e.entry_id, e.matter_id, e.source_key, e.source_json, e.status, e.superseded_by, e.created_at, e.summary, e.summary_author_json, e.summary_author_role
           FROM memory_matter_entries e INNER JOIN memory_matters m ON m.matter_id = e.matter_id
           WHERE m.owner_user_id = ?`,
        )
        .all(ownerUserId) as RawEntryRow[]
    ).map((row) => [row.entry_id, row]),
  );
  const matterRows = new Map(
    (
      db
        .prepare(
          `SELECT matter_id, revision, description, description_author_json, description_author_role, description_entry_id
           FROM memory_matters WHERE owner_user_id = ?`,
        )
        .all(ownerUserId) as RawMatterRow[]
    ).map((row) => [row.matter_id, row]),
  );
  const requestsByMatter = groupRequestsByMatter(allRequests, new Set(matterRows.keys()));
  const descriptionOwnerByMatter = new Map<string, ParsedRequestRecord | null>();
  for (const [matterId, matter] of matterRows) {
    descriptionOwnerByMatter.set(
      matterId,
      resolveDescriptionOwnerRequest(matter, requestsByMatter.get(matterId) ?? []),
    );
  }

  const candidates = new Map<string, WatcherBackfillCandidateMeta>();
  const candidateCatIds = new Set<string>();
  let minRecordedAt = Number.POSITIVE_INFINITY;
  for (const req of allRequests) {
    if (!req.catId) continue;
    const matter = matterRows.get(req.matterId);
    if (!matter) continue;
    const hasEntry = req.authoredEntryIds.some((id) =>
      entryMatchesRequestCandidate(entryRows.get(id), req, firstEntryRevision),
    );
    if (!hasEntry && !matterMatchesDescriptionCandidate(matter, req, descriptionOwnerByMatter)) continue;
    candidates.set(req.key, {
      matterId: req.matterId,
      operation: req.operation,
      revision: req.revision,
      recordedAt: req.recordedAt,
      entrySummaries: req.entrySummaries,
      ...(req.descriptionAfter !== undefined ? { descriptionAfter: req.descriptionAfter } : {}),
    });
    candidateCatIds.add(req.catId);
    minRecordedAt = req.recordedAt === 0 ? 0 : Math.min(minRecordedAt, req.recordedAt);
  }
  return { candidates, candidateCatIds, minRecordedAt: Number.isFinite(minRecordedAt) ? minRecordedAt : 0 };
}

function readExistingAuditSummary(db: Database.Database): PersistedAuditSummary | null {
  const row = db
    .prepare('SELECT summary_json FROM memory_matter_author_role_backfills WHERE migration_id = ?')
    .get(WATCHER_MATTER_ROLE_BACKFILL_ID) as { summary_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.summary_json) as Partial<PersistedAuditSummary>;
    const status = parsed.status === 'incomplete' ? 'incomplete' : 'completed';
    return {
      status,
      ...(parsed.incompleteReason ? { incompleteReason: parsed.incompleteReason } : {}),
      ...(Array.isArray(parsed.missingSessions) ? { missingSessions: parsed.missingSessions } : {}),
      scannedRequests: typeof parsed.scannedRequests === 'number' ? parsed.scannedRequests : 0,
      verifiedWatcherRequests: typeof parsed.verifiedWatcherRequests === 'number' ? parsed.verifiedWatcherRequests : 0,
      ...(Array.isArray(parsed.appliedApprovals) ? { appliedApprovals: parsed.appliedApprovals } : {}),
      entriesUpdated: Array.isArray(parsed.entriesUpdated) ? parsed.entriesUpdated : [],
      descriptionsUpdated: Array.isArray(parsed.descriptionsUpdated) ? parsed.descriptionsUpdated : [],
    };
  } catch {
    return null;
  }
}

/** Return the audited entry IDs whose `summary_author_role` was upgraded from NULL to `'watcher'` by V86 backfill. */
export function loadBackfilledWatcherEntryIds(db: Database.Database): Set<string> {
  const ids = new Set<string>();
  try {
    const summary = readExistingAuditSummary(db);
    if (!summary) return ids;
    for (const entry of summary.entriesUpdated) {
      if (
        entry.table === 'memory_matter_entries' &&
        entry.previousRole === null &&
        entry.newRole === 'watcher' &&
        typeof entry.entryId === 'string'
      ) {
        ids.add(entry.entryId);
      }
    }
  } catch {
    // Table absent on pre-V86 databases.
  }
  return ids;
}

function mergeByKey<T>(existing: readonly T[], added: readonly T[], keyOf: (item: T) => string): T[] {
  const merged = new Map<string, T>();
  for (const item of existing) merged.set(keyOf(item), item);
  for (const item of added) {
    if (!merged.has(keyOf(item))) merged.set(keyOf(item), item);
  }
  return [...merged.values()];
}

function persistAuditSummary(db: Database.Database, current: PersistedAuditSummary): void {
  const prior = readExistingAuditSummary(db);
  const mergedApprovals = mergeByKey(
    prior?.appliedApprovals ?? [],
    current.appliedApprovals ?? [],
    (item) => `${item.actorKey}\0${item.requestId}`,
  );
  const merged: PersistedAuditSummary = prior
    ? {
        status: current.status,
        ...(current.incompleteReason ? { incompleteReason: current.incompleteReason } : {}),
        ...(current.missingSessions ? { missingSessions: current.missingSessions } : {}),
        scannedRequests: Math.max(prior.scannedRequests, current.scannedRequests),
        verifiedWatcherRequests: Math.max(prior.verifiedWatcherRequests, current.verifiedWatcherRequests),
        ...(mergedApprovals.length > 0 ? { appliedApprovals: mergedApprovals } : {}),
        entriesUpdated: mergeByKey(prior.entriesUpdated, current.entriesUpdated, (item) => item.entryId),
        descriptionsUpdated: mergeByKey(
          prior.descriptionsUpdated,
          current.descriptionsUpdated,
          (item) => item.matterId,
        ),
      }
    : current;
  db.prepare(
    'INSERT OR REPLACE INTO memory_matter_author_role_backfills (migration_id, completed_at, summary_json) VALUES (?, ?, ?)',
  ).run(WATCHER_MATTER_ROLE_BACKFILL_ID, new Date().toISOString(), JSON.stringify(merged));
}

function isApprovedItemShape(value: unknown): value is ApprovedWatcherBackfillRequest {
  if (!isRecord(value)) return false;
  return (
    typeof value.actorKey === 'string' &&
    value.actorKey.startsWith('cat:') &&
    typeof value.requestId === 'string' &&
    value.requestId.length > 0 &&
    typeof value.matterId === 'string' &&
    value.matterId.length > 0 &&
    typeof value.revision === 'number' &&
    typeof value.recordedAt === 'number' &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    (value.invocationId === undefined || typeof value.invocationId === 'string')
  );
}

type ManifestLoadResult =
  | { status: 'none' }
  | { status: 'invalid'; error: string }
  | { status: 'loaded'; approvedRequests: ApprovedWatcherBackfillRequest[]; sealRemainingAsReviewed: boolean };

async function loadApprovedManifest(
  manifestPath: string | undefined,
  ownerUserId: string,
): Promise<ManifestLoadResult> {
  if (!manifestPath) return { status: 'none' };
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
    if (code === 'ENOENT') return { status: 'none' };
    return { status: 'invalid', error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<WatcherMatterBackfillManifest>;
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      parsed.ownerUserId !== ownerUserId ||
      !Array.isArray(parsed.approvedRequests) ||
      !parsed.approvedRequests.every(isApprovedItemShape)
    ) {
      return { status: 'invalid', error: 'invalid_manifest_schema' };
    }
    return {
      status: 'loaded',
      approvedRequests: parsed.approvedRequests,
      sealRemainingAsReviewed: parsed.sealRemainingAsReviewed === true,
    };
  } catch (error) {
    return { status: 'invalid', error: error instanceof Error ? error.message : String(error) };
  }
}

function buildPlannedCandidates(
  allRequests: readonly ParsedRequestRecord[],
  verifiedProofs: ReadonlyMap<string, VerifiedWatcherRequestProof>,
  firstEntryRevision: ReadonlyMap<string, number>,
): PlannedWatcherBackfillRequest[] {
  const planned: PlannedWatcherBackfillRequest[] = [];
  for (const req of allRequests) {
    const proof = verifiedProofs.get(req.key);
    if (!proof) continue;
    const createdEntryIds = req.authoredEntryIds.filter((entryId) => firstEntryRevision.get(entryId) === req.revision);
    planned.push({
      actorKey: proof.actorKey,
      requestId: proof.requestId,
      matterId: req.matterId,
      revision: req.revision,
      recordedAt: req.recordedAt,
      sessionId: proof.sessionId,
      threadId: proof.threadId,
      ...(proof.invocationId ? { invocationId: proof.invocationId } : {}),
      operation: req.operation,
      authoredEntryIds: createdEntryIds,
      proof: proof.proof,
    });
  }
  return planned;
}

function approvalMatchesPlanned(
  approval: ApprovedWatcherBackfillRequest,
  candidate: Pick<
    ApprovedWatcherBackfillRequest,
    'actorKey' | 'requestId' | 'matterId' | 'revision' | 'recordedAt' | 'sessionId' | 'invocationId'
  >,
): boolean {
  return (
    approval.actorKey === candidate.actorKey &&
    approval.requestId === candidate.requestId &&
    approval.matterId === candidate.matterId &&
    approval.revision === candidate.revision &&
    approval.recordedAt === candidate.recordedAt &&
    approval.sessionId === candidate.sessionId &&
    (approval.invocationId === undefined || approval.invocationId === candidate.invocationId)
  );
}

function isPreviouslyAuditedApproval(
  priorAudit: PersistedAuditSummary | null,
  approval: ApprovedWatcherBackfillRequest,
): boolean {
  if (!priorAudit?.appliedApprovals?.length) return false;
  return priorAudit.appliedApprovals.some((recorded) => approvalMatchesPlanned(approval, recorded));
}

function requestApprovalKey(item: Pick<ApprovedWatcherBackfillRequest, 'actorKey' | 'requestId'>): string {
  return `${item.actorKey}\0${item.requestId}`;
}

function exactApprovalKey(item: ApprovedWatcherBackfillRequest): string {
  return JSON.stringify([
    item.actorKey,
    item.requestId,
    item.matterId,
    item.revision,
    item.recordedAt,
    item.sessionId,
    item.invocationId ?? null,
  ]);
}

function sortApprovalsDeterministically(
  items: readonly ApprovedWatcherBackfillRequest[],
): ApprovedWatcherBackfillRequest[] {
  return [...items].sort((a, b) => exactApprovalKey(a).localeCompare(exactApprovalKey(b)));
}

function toApprovedRecord(candidate: PlannedWatcherBackfillRequest): ApprovedWatcherBackfillRequest {
  return {
    actorKey: candidate.actorKey,
    requestId: candidate.requestId,
    matterId: candidate.matterId,
    revision: candidate.revision,
    recordedAt: candidate.recordedAt,
    sessionId: candidate.sessionId,
    ...(candidate.invocationId ? { invocationId: candidate.invocationId } : {}),
  };
}

function intersectApprovedWithHardEvidence(params: {
  planned: readonly PlannedWatcherBackfillRequest[];
  verifiedProofs: ReadonlyMap<string, VerifiedWatcherRequestProof>;
  approvedRequests: readonly ApprovedWatcherBackfillRequest[];
  conflictingKeys: ReadonlySet<string>;
  priorAudit: PersistedAuditSummary | null;
}): {
  admittedProofs: Map<string, VerifiedWatcherRequestProof>;
  admittedApprovals: ApprovedWatcherBackfillRequest[];
  pendingVerification: PlannedWatcherBackfillRequest[];
  rejectedApprovals: ApprovedWatcherBackfillRequest[];
} {
  const approvedByKey = new Map<string, ApprovedWatcherBackfillRequest>();
  for (const item of params.approvedRequests) {
    const key = requestApprovalKey(item);
    if (!params.conflictingKeys.has(key)) approvedByKey.set(key, item);
  }
  const admittedProofs = new Map<string, VerifiedWatcherRequestProof>();
  const admittedApprovals: ApprovedWatcherBackfillRequest[] = [];
  const pendingVerification: PlannedWatcherBackfillRequest[] = [];
  for (const candidate of params.planned) {
    const key = requestApprovalKey(candidate);
    const approval = approvedByKey.get(key);
    const proof = params.verifiedProofs.get(key);
    if (!params.conflictingKeys.has(key) && approval && proof && approvalMatchesPlanned(approval, candidate)) {
      admittedProofs.set(key, proof);
      admittedApprovals.push(toApprovedRecord(candidate));
    } else {
      pendingVerification.push(candidate);
    }
  }
  const rejectedApprovals = sortApprovalsDeterministically(
    params.approvedRequests.filter((approval) => {
      const key = requestApprovalKey(approval);
      if (params.conflictingKeys.has(key)) return true;
      return (
        !admittedApprovals.some((admitted) => approvalMatchesPlanned(approval, admitted)) &&
        !isPreviouslyAuditedApproval(params.priorAudit, approval)
      );
    }),
  );
  return { admittedProofs, admittedApprovals, pendingVerification, rejectedApprovals };
}

function computeCanonicalWatcherSourceKey(entry: RawEntryRow): string | null {
  if (entry.status !== 'active' || !entry.summary || !entry.summary_author_json) return null;
  try {
    return matterDigest({
      source: JSON.parse(entry.source_json) as unknown,
      summary: entry.summary,
      writer: JSON.parse(entry.summary_author_json) as unknown,
      writerRole: 'watcher',
    });
  } catch {
    return null;
  }
}

function applyWatcherRoleToEntryRow(
  db: Database.Database,
  live: RawEntryRow,
): { updated: boolean; previousSourceKey?: string; newSourceKey?: string } {
  if (!live.summary_author_json) return { updated: false };
  const targetSourceKey = computeCanonicalWatcherSourceKey(live);
  if (targetSourceKey && targetSourceKey !== live.source_key) {
    const collision = db
      .prepare('SELECT entry_id, status FROM memory_matter_entries WHERE matter_id = ? AND source_key = ?')
      .get(live.matter_id, targetSourceKey) as { entry_id: string; status: string } | undefined;
    if (collision && collision.entry_id !== live.entry_id && collision.status !== 'active') {
      db.prepare(
        "UPDATE memory_matter_entries SET source_key = 'history:' || entry_id WHERE entry_id = ? AND matter_id = ?",
      ).run(collision.entry_id, live.matter_id);
    }
    // When another active row already holds the canonical watcher key, detach this historical row from
    // the ordinary dedup slot so future ordinary same-cat writes are never absorbed into a watcher row.
    const nextSourceKey =
      collision && collision.entry_id !== live.entry_id && collision.status === 'active'
        ? `watcher-backfill:${live.entry_id}`
        : targetSourceKey;
    const info = db
      .prepare(
        `UPDATE memory_matter_entries SET summary_author_role = 'watcher', source_key = ?
         WHERE entry_id = ? AND matter_id = ? AND summary_author_role IS NULL AND summary_author_json = ?`,
      )
      .run(nextSourceKey, live.entry_id, live.matter_id, live.summary_author_json);
    return info.changes === 1
      ? { updated: true, previousSourceKey: live.source_key, newSourceKey: nextSourceKey }
      : { updated: false };
  }
  const info = db
    .prepare(
      `UPDATE memory_matter_entries SET summary_author_role = 'watcher'
       WHERE entry_id = ? AND matter_id = ? AND summary_author_role IS NULL AND summary_author_json = ?`,
    )
    .run(live.entry_id, live.matter_id, live.summary_author_json);
  return { updated: info.changes === 1 };
}

function applyDirectEntryBackfill(
  db: Database.Database,
  selectEntry: Database.Statement,
  req: ParsedRequestRecord,
  proof: VerifiedWatcherRequestProof,
  firstEntryRevision: ReadonlyMap<string, number>,
  entryAuditById: Map<string, BackfilledEntryRecord>,
  entriesUpdated: BackfilledEntryRecord[],
): void {
  for (const entryId of req.authoredEntryIds) {
    if (entryAuditById.has(entryId)) continue;
    const live = selectEntry.get(entryId, req.matterId) as RawEntryRow | undefined;
    if (!entryMatchesRequestCandidate(live, req, firstEntryRevision) || !live) continue;
    const applied = applyWatcherRoleToEntryRow(db, live);
    if (!applied.updated) continue;
    const record: BackfilledEntryRecord = {
      table: 'memory_matter_entries',
      matterId: live.matter_id,
      entryId: live.entry_id,
      status: live.status,
      actorKey: proof.actorKey,
      requestId: proof.requestId,
      sessionId: proof.sessionId,
      ...(proof.invocationId ? { invocationId: proof.invocationId } : {}),
      ...(applied.previousSourceKey ? { previousSourceKey: applied.previousSourceKey } : {}),
      ...(applied.newSourceKey ? { newSourceKey: applied.newSourceKey } : {}),
      proof: proof.proof,
      previousRole: null,
      newRole: 'watcher',
    };
    entriesUpdated.push(record);
    entryAuditById.set(live.entry_id, record);
  }
}

function backfillDirectEntries(
  db: Database.Database,
  allRequests: readonly ParsedRequestRecord[],
  verifiedProofs: ReadonlyMap<string, VerifiedWatcherRequestProof>,
  firstEntryRevision: ReadonlyMap<string, number>,
): {
  entriesUpdated: BackfilledEntryRecord[];
  entryAuditById: Map<string, BackfilledEntryRecord>;
  touchedMatters: Set<string>;
} {
  const selectEntry = db.prepare(
    'SELECT entry_id, matter_id, source_key, source_json, status, superseded_by, created_at, summary, summary_author_json, summary_author_role FROM memory_matter_entries WHERE entry_id = ? AND matter_id = ?',
  );
  const entriesUpdated: BackfilledEntryRecord[] = [];
  const entryAuditById = new Map<string, BackfilledEntryRecord>();
  const touchedMatters = new Set<string>();
  for (const req of allRequests) {
    const proof = verifiedProofs.get(req.key);
    if (!proof) continue;
    touchedMatters.add(req.matterId);
    applyDirectEntryBackfill(db, selectEntry, req, proof, firstEntryRevision, entryAuditById, entriesUpdated);
  }
  return { entriesUpdated, entryAuditById, touchedMatters };
}

function indexSourceOnlyCorrections(allRequests: readonly ParsedRequestRecord[]): Map<string, ParsedRequestRecord> {
  const byPreviousEntry = new Map<string, ParsedRequestRecord>();
  for (const req of allRequests) {
    if (req.operation === 'correct' && req.previousEntryId && req.entryIds.length > 0) {
      byPreviousEntry.set(req.previousEntryId, req);
    }
  }
  return byPreviousEntry;
}

function isFreshSourceOnlySuccessor(
  current: RawEntryRow,
  next: RawEntryRow | undefined,
  correction: ParsedRequestRecord | undefined,
  firstEntryRevision: ReadonlyMap<string, number>,
): next is RawEntryRow {
  if (!next || !correction || next.matter_id !== current.matter_id) return false;
  if (next.summary !== current.summary || next.summary_author_json !== current.summary_author_json) return false;
  if (correction.previousSummary !== next.summary || !correction.entryIds.includes(next.entry_id)) return false;
  // Reject deduped repoints onto pre-existing entries even when both writes share a millisecond.
  if (firstEntryRevision.get(next.entry_id) !== correction.revision) return false;
  return correction.recordedAt > 0 && next.created_at === correction.recordedAt;
}

function buildPropagatedRecord(
  seed: BackfilledEntryRecord,
  current: RawEntryRow,
  next: RawEntryRow,
  applied: { previousSourceKey?: string; newSourceKey?: string },
): BackfilledEntryRecord {
  const { previousSourceKey: _p, newSourceKey: _n, ...base } = seed;
  return {
    ...base,
    entryId: next.entry_id,
    status: next.status,
    propagatedFromEntryId: current.entry_id,
    ...(applied.previousSourceKey ? { previousSourceKey: applied.previousSourceKey } : {}),
    ...(applied.newSourceKey ? { newSourceKey: applied.newSourceKey } : {}),
  };
}

function propagateSingleSuccessorChain(
  db: Database.Database,
  selectById: Database.Statement,
  correctionsByPrev: ReadonlyMap<string, ParsedRequestRecord>,
  firstEntryRevision: ReadonlyMap<string, number>,
  seed: BackfilledEntryRecord,
  entriesUpdated: BackfilledEntryRecord[],
  entryAuditById: Map<string, BackfilledEntryRecord>,
): void {
  let current = selectById.get(seed.entryId) as RawEntryRow | undefined;
  while (current?.superseded_by) {
    const next = selectById.get(current.superseded_by) as RawEntryRow | undefined;
    if (!isFreshSourceOnlySuccessor(current, next, correctionsByPrev.get(current.entry_id), firstEntryRevision)) break;
    if (next.summary_author_role === null && !entryAuditById.has(next.entry_id)) {
      const applied = applyWatcherRoleToEntryRow(db, next);
      if (applied.updated) {
        const record = buildPropagatedRecord(seed, current, next, applied);
        entriesUpdated.push(record);
        entryAuditById.set(next.entry_id, record);
      }
    }
    current = next;
  }
}

function propagateUnchangedSummarySuccessors(
  db: Database.Database,
  allRequests: readonly ParsedRequestRecord[],
  firstEntryRevision: ReadonlyMap<string, number>,
  entriesUpdated: BackfilledEntryRecord[],
  entryAuditById: Map<string, BackfilledEntryRecord>,
): void {
  const selectById = db.prepare(
    'SELECT entry_id, matter_id, source_key, source_json, status, superseded_by, created_at, summary, summary_author_json, summary_author_role FROM memory_matter_entries WHERE entry_id = ?',
  );
  const correctionsByPrev = indexSourceOnlyCorrections(allRequests);
  for (const seed of [...entriesUpdated]) {
    propagateSingleSuccessorChain(
      db,
      selectById,
      correctionsByPrev,
      firstEntryRevision,
      seed,
      entriesUpdated,
      entryAuditById,
    );
  }
}

function buildDescriptionRecord(
  matterId: string,
  revision: number,
  proof: VerifiedWatcherRequestProof,
  viaDescriptionEntryId?: string,
): BackfilledDescriptionRecord {
  return {
    table: 'memory_matters',
    matterId,
    revision,
    actorKey: proof.actorKey,
    requestId: proof.requestId,
    sessionId: proof.sessionId,
    ...(proof.invocationId ? { invocationId: proof.invocationId } : {}),
    ...(viaDescriptionEntryId ? { viaDescriptionEntryId } : {}),
    proof: proof.proof,
    previousRole: null,
    newRole: 'watcher',
  };
}

function resolveDescriptionWatcherMatch(
  matter: RawMatterRow,
  descCatId: string,
  matterRequests: readonly ParsedRequestRecord[],
  verifiedProofs: ReadonlyMap<string, VerifiedWatcherRequestProof>,
): BackfilledDescriptionRecord | null {
  const owner = resolveDescriptionOwnerRequest(matter, matterRequests);
  if (!owner || owner.catId !== descCatId) return null;
  const proof = verifiedProofs.get(owner.key);
  return proof
    ? buildDescriptionRecord(matter.matter_id, owner.revision, proof, matter.description_entry_id ?? undefined)
    : null;
}

function groupRequestsByMatter(
  allRequests: readonly ParsedRequestRecord[],
  touchedMatters: ReadonlySet<string>,
): Map<string, ParsedRequestRecord[]> {
  const byMatter = new Map<string, ParsedRequestRecord[]>();
  for (const req of allRequests) {
    if (!touchedMatters.has(req.matterId)) continue;
    const list = byMatter.get(req.matterId) ?? [];
    list.push(req);
    byMatter.set(req.matterId, list);
  }
  return byMatter;
}

function backfillMatterDescriptions(
  db: Database.Database,
  ownerUserId: string,
  touchedMatters: ReadonlySet<string>,
  allRequests: readonly ParsedRequestRecord[],
  verifiedProofs: ReadonlyMap<string, VerifiedWatcherRequestProof>,
): BackfilledDescriptionRecord[] {
  const selectMatter = db.prepare(
    'SELECT matter_id, revision, description, description_author_json, description_author_role, description_entry_id FROM memory_matters WHERE matter_id = ? AND owner_user_id = ?',
  );
  const updateDesc = db.prepare(
    `UPDATE memory_matters SET description_author_role = 'watcher'
     WHERE matter_id = ? AND owner_user_id = ? AND description_author_role IS NULL AND description_author_json = ?`,
  );
  const requestsByMatter = groupRequestsByMatter(allRequests, touchedMatters);
  const updated: BackfilledDescriptionRecord[] = [];
  for (const matterId of touchedMatters) {
    const matter = selectMatter.get(matterId, ownerUserId) as RawMatterRow | undefined;
    if (!matter || matter.description_author_role !== null || !matter.description || !matter.description_author_json)
      continue;
    const descCatId = parseAgentCatId(matter.description_author_json);
    if (!descCatId) continue;
    const match = resolveDescriptionWatcherMatch(
      matter,
      descCatId,
      requestsByMatter.get(matterId) ?? [],
      verifiedProofs,
    );
    if (match && updateDesc.run(matter.matter_id, ownerUserId, matter.description_author_json).changes === 1)
      updated.push(match);
  }
  return updated;
}

/**
 * Stage 1 (read-only): reconcile historical unattributed Matter writes against hard system evidence
 * without mutating SQLite. Produces an auditable candidate list whose origins can be verified before apply.
 */
export async function planWatcherMatterRoleBackfill(
  deps: PlanWatcherMatterBackfillDeps,
): Promise<WatcherMatterBackfillPlan> {
  const allRequests = loadParsedRequests(deps.db, deps.ownerUserId);
  const firstEntryRevision = indexFirstEntryRevision(allRequests);
  const { candidates, candidateCatIds, minRecordedAt } = collectCandidateScope(
    deps.db,
    deps.ownerUserId,
    allRequests,
    firstEntryRevision,
  );
  if (candidates.size === 0) {
    return {
      status: 'ready',
      scannedRequests: allRequests.length,
      candidates: [],
      missingSessions: [],
      readErrors: [],
    };
  }
  const discovery = await findHardVerifiedWatcherMatterRequests({
    ownerUserId: deps.ownerUserId,
    transcriptDataDir: deps.transcriptDataDir,
    candidates,
    candidateCatIds,
    minRecordedAt,
    sessions: deps.sessions,
    executions: deps.executions,
    watcherPanelLedger: deps.watcherPanelLedger,
  });
  if (discovery.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: discovery.reason,
      scannedRequests: allRequests.length,
      candidates: [],
      missingSessions: [],
      readErrors: [],
    };
  }
  return {
    status: 'ready',
    scannedRequests: allRequests.length,
    candidates: buildPlannedCandidates(allRequests, discovery.verified, firstEntryRevision),
    ...(discovery.incompleteReason ? { incompleteReason: discovery.incompleteReason } : {}),
    missingSessions: discovery.missingSessions,
    readErrors: discovery.readErrors,
  };
}

function resolveIncompleteReason(params: {
  hasExplicitReviewBatch: boolean;
  discoveryIncomplete?: 'missing_known_watcher_sessions' | 'transcript_read_error';
  pendingVerification: readonly PlannedWatcherBackfillRequest[];
  rejectedApprovals: readonly ApprovedWatcherBackfillRequest[];
  sealRemainingAsReviewed: boolean;
}): WatcherBackfillIncompleteReason | undefined {
  if (params.discoveryIncomplete) return params.discoveryIncomplete;
  if (params.rejectedApprovals.length > 0) return 'unverified_approved_requests';
  if (!params.hasExplicitReviewBatch) return 'awaiting_verified_manifest';
  if (params.pendingVerification.length > 0 && !params.sealRemainingAsReviewed) return 'awaiting_verified_manifest';
  return undefined;
}

function logAndBuildBackfillOutcome(params: {
  deps: BackfillWatcherMatterRolesDeps;
  scannedRequests: number;
  admittedCount: number;
  entriesUpdated: BackfilledEntryRecord[];
  descriptionsUpdated: BackfilledDescriptionRecord[];
  incompleteReason?: WatcherBackfillIncompleteReason;
  missingSessions: WatcherBackfillMissingSession[];
  pendingVerification: PlannedWatcherBackfillRequest[];
  rejectedApprovals: ApprovedWatcherBackfillRequest[];
}): BackfillWatcherMatterRolesResult {
  const { deps, entriesUpdated, descriptionsUpdated, incompleteReason } = params;
  for (const item of [...entriesUpdated, ...descriptionsUpdated]) {
    deps.logger?.info(
      { migrationId: WATCHER_MATTER_ROLE_BACKFILL_ID, ...item },
      '[matter-backfill] Backfilled watcher author role',
    );
  }
  for (const candidate of params.pendingVerification) {
    deps.logger?.info(
      { migrationId: WATCHER_MATTER_ROLE_BACKFILL_ID, ...candidate },
      '[matter-backfill] Pending watcher matter write awaiting verified manifest',
    );
  }
  if (incompleteReason) {
    deps.logger?.warn(
      {
        migrationId: WATCHER_MATTER_ROLE_BACKFILL_ID,
        reason: incompleteReason,
        missingSessions: params.missingSessions,
        pendingVerification: params.pendingVerification.length,
        rejectedApprovals: params.rejectedApprovals.length,
        entriesUpdated: entriesUpdated.length,
        descriptionsUpdated: descriptionsUpdated.length,
      },
      '[matter-backfill] Watcher matter backfill incomplete; preserved committed rollback audit and deferred completion fence',
    );
    return {
      skipped: false,
      incomplete: true,
      reason: incompleteReason,
      ...(params.missingSessions.length > 0 ? { missingSessions: params.missingSessions } : {}),
      ...(params.pendingVerification.length > 0 ? { pendingVerification: params.pendingVerification } : {}),
      ...(params.rejectedApprovals.length > 0 ? { rejectedApprovals: params.rejectedApprovals } : {}),
      scannedRequests: params.scannedRequests,
      verifiedWatcherRequests: params.admittedCount,
      entriesUpdated,
      descriptionsUpdated,
    };
  }
  deps.logger?.info(
    {
      migrationId: WATCHER_MATTER_ROLE_BACKFILL_ID,
      scannedRequests: params.scannedRequests,
      verifiedWatcherRequests: params.admittedCount,
      entriesUpdated: entriesUpdated.length,
      descriptionsUpdated: descriptionsUpdated.length,
    },
    '[matter-backfill] Watcher matter author role backfill completed',
  );
  return {
    skipped: false,
    scannedRequests: params.scannedRequests,
    verifiedWatcherRequests: params.admittedCount,
    entriesUpdated,
    descriptionsUpdated,
  };
}

async function commitVerifiedBackfill(params: {
  deps: BackfillWatcherMatterRolesDeps;
  allRequests: readonly ParsedRequestRecord[];
  firstEntryRevision: ReadonlyMap<string, number>;
  admittedProofs: ReadonlyMap<string, VerifiedWatcherRequestProof>;
  admittedApprovals: readonly ApprovedWatcherBackfillRequest[];
  incompleteReason?: WatcherBackfillIncompleteReason;
  missingSessions: WatcherBackfillMissingSession[];
}): Promise<{ entriesUpdated: BackfilledEntryRecord[]; descriptionsUpdated: BackfilledDescriptionRecord[] }> {
  const {
    deps,
    allRequests,
    firstEntryRevision,
    admittedProofs,
    admittedApprovals,
    incompleteReason,
    missingSessions,
  } = params;
  let entriesUpdated: BackfilledEntryRecord[] = [];
  let descriptionsUpdated: BackfilledDescriptionRecord[] = [];
  await deps.runWrite(() => {
    deps.db.transaction(() => {
      const direct = backfillDirectEntries(deps.db, allRequests, admittedProofs, firstEntryRevision);
      propagateUnchangedSummarySuccessors(
        deps.db,
        allRequests,
        firstEntryRevision,
        direct.entriesUpdated,
        direct.entryAuditById,
      );
      descriptionsUpdated = backfillMatterDescriptions(
        deps.db,
        deps.ownerUserId,
        direct.touchedMatters,
        allRequests,
        admittedProofs,
      );
      entriesUpdated = direct.entriesUpdated;
      persistAuditSummary(deps.db, {
        status: incompleteReason ? 'incomplete' : 'completed',
        ...(incompleteReason ? { incompleteReason } : {}),
        ...(missingSessions.length > 0 ? { missingSessions } : {}),
        scannedRequests: allRequests.length,
        verifiedWatcherRequests: admittedProofs.size,
        ...(admittedApprovals.length > 0 ? { appliedApprovals: [...admittedApprovals] } : {}),
        entriesUpdated,
        descriptionsUpdated,
      });
    })();
  });
  return { entriesUpdated, descriptionsUpdated };
}

async function resolveApprovalBatch(deps: BackfillWatcherMatterRolesDeps): Promise<
  | { status: 'invalid'; error: string }
  | {
      status: 'ok';
      hasExplicitReviewBatch: boolean;
      approvedRequests: ApprovedWatcherBackfillRequest[];
      conflictingKeys: Set<string>;
      sealRemaining: boolean;
    }
> {
  const manifest = await loadApprovedManifest(deps.manifestPath, deps.ownerUserId);
  if (manifest.status === 'invalid') return { status: 'invalid', error: manifest.error };
  // Deduplicate only identical full tuples so conflicting coordinates for the same (actorKey, requestId) remain visible.
  const approvedRequests = mergeByKey(
    deps.approvedRequests ?? [],
    manifest.status === 'loaded' ? manifest.approvedRequests : [],
    exactApprovalKey,
  );
  const countByRequestKey = new Map<string, number>();
  for (const item of approvedRequests) {
    const key = requestApprovalKey(item);
    countByRequestKey.set(key, (countByRequestKey.get(key) ?? 0) + 1);
  }
  const conflictingKeys = new Set<string>();
  for (const [key, count] of countByRequestKey) {
    if (count > 1) conflictingKeys.add(key);
  }
  const sealRemaining =
    deps.sealRemainingAsReviewed === true || (manifest.status === 'loaded' && manifest.sealRemainingAsReviewed);
  const hasExplicitReviewBatch = manifest.status === 'loaded' || deps.approvedRequests !== undefined || sealRemaining;
  return { status: 'ok', hasExplicitReviewBatch, approvedRequests, conflictingKeys, sealRemaining };
}

/**
 * Stage 2 (atomic apply): backfill `summary_author_role = 'watcher'` and `description_author_role = 'watcher'`
 * ONLY for the double-verified intersection of explicitly reconciled `approvedRequests` (or local runtime
 * `manifestPath`) AND live hard system evidence. Unapproved or replay-indistinguishable candidates remain untouched.
 */
export async function backfillWatcherMatterAuthorRoles(
  deps: BackfillWatcherMatterRolesDeps,
): Promise<BackfillWatcherMatterRolesResult> {
  const priorAudit = readExistingAuditSummary(deps.db);
  const batch = await resolveApprovalBatch(deps);
  if (batch.status === 'invalid') {
    deps.logger?.warn(
      { migrationId: WATCHER_MATTER_ROLE_BACKFILL_ID, manifestPath: deps.manifestPath, error: batch.error },
      '[matter-backfill] Backfill manifest unreadable or invalid; deferring without mutating Matter roles',
    );
    return {
      skipped: false,
      incomplete: true,
      reason: 'manifest_unreadable',
      scannedRequests: 0,
      verifiedWatcherRequests: 0,
      entriesUpdated: [],
      descriptionsUpdated: [],
    };
  }
  const hasNewApprovedItems =
    batch.conflictingKeys.size > 0 ||
    batch.approvedRequests.some((approval) => !isPreviouslyAuditedApproval(priorAudit, approval));
  if (!deps.force && priorAudit?.status === 'completed' && !hasNewApprovedItems) {
    return { skipped: true, reason: 'already_completed', entriesUpdated: [], descriptionsUpdated: [] };
  }

  const allRequests = loadParsedRequests(deps.db, deps.ownerUserId);
  const firstEntryRevision = indexFirstEntryRevision(allRequests);

  const { candidates, candidateCatIds, minRecordedAt } = collectCandidateScope(
    deps.db,
    deps.ownerUserId,
    allRequests,
    firstEntryRevision,
  );
  if (candidates.size === 0) {
    const rejectedApprovals = sortApprovalsDeterministically(
      batch.approvedRequests.filter(
        (approval) =>
          batch.conflictingKeys.has(requestApprovalKey(approval)) || !isPreviouslyAuditedApproval(priorAudit, approval),
      ),
    );
    if (rejectedApprovals.length > 0) {
      return logAndBuildBackfillOutcome({
        deps,
        scannedRequests: allRequests.length,
        admittedCount: 0,
        entriesUpdated: [],
        descriptionsUpdated: [],
        incompleteReason: 'unverified_approved_requests',
        missingSessions: [],
        pendingVerification: [],
        rejectedApprovals,
      });
    }
    await deps.runWrite(() =>
      persistAuditSummary(deps.db, {
        status: 'completed',
        scannedRequests: allRequests.length,
        verifiedWatcherRequests: 0,
        entriesUpdated: [],
        descriptionsUpdated: [],
      }),
    );
    return {
      skipped: false,
      scannedRequests: allRequests.length,
      verifiedWatcherRequests: 0,
      entriesUpdated: [],
      descriptionsUpdated: [],
    };
  }

  const discovery = await findHardVerifiedWatcherMatterRequests({
    ownerUserId: deps.ownerUserId,
    transcriptDataDir: deps.transcriptDataDir,
    candidates,
    candidateCatIds,
    minRecordedAt,
    sessions: deps.sessions,
    executions: deps.executions,
    watcherPanelLedger: deps.watcherPanelLedger,
  });
  if (discovery.status === 'unavailable') {
    deps.logger?.warn(
      { migrationId: WATCHER_MATTER_ROLE_BACKFILL_ID, reason: discovery.reason, pendingCandidates: candidates.size },
      '[matter-backfill] Transcript directory unavailable; deferring completion marker until next startup',
    );
    return {
      skipped: false,
      incomplete: true,
      reason: discovery.reason,
      scannedRequests: allRequests.length,
      verifiedWatcherRequests: 0,
      entriesUpdated: [],
      descriptionsUpdated: [],
    };
  }

  const planned = buildPlannedCandidates(allRequests, discovery.verified, firstEntryRevision);
  const { admittedProofs, admittedApprovals, pendingVerification, rejectedApprovals } =
    intersectApprovedWithHardEvidence({
      planned,
      verifiedProofs: discovery.verified,
      approvedRequests: batch.approvedRequests,
      conflictingKeys: batch.conflictingKeys,
      priorAudit,
    });
  const incompleteReason = resolveIncompleteReason({
    hasExplicitReviewBatch: batch.hasExplicitReviewBatch,
    discoveryIncomplete: discovery.incompleteReason,
    pendingVerification,
    rejectedApprovals,
    sealRemainingAsReviewed: batch.sealRemaining,
  });

  if (admittedProofs.size === 0 && incompleteReason) {
    return logAndBuildBackfillOutcome({
      deps,
      scannedRequests: allRequests.length,
      admittedCount: 0,
      entriesUpdated: [],
      descriptionsUpdated: [],
      incompleteReason,
      missingSessions: discovery.missingSessions,
      pendingVerification,
      rejectedApprovals,
    });
  }

  const { entriesUpdated, descriptionsUpdated } = await commitVerifiedBackfill({
    deps,
    allRequests,
    firstEntryRevision,
    admittedProofs,
    admittedApprovals,
    ...(incompleteReason ? { incompleteReason } : {}),
    missingSessions: discovery.missingSessions,
  });

  return logAndBuildBackfillOutcome({
    deps,
    scannedRequests: allRequests.length,
    admittedCount: admittedProofs.size,
    entriesUpdated,
    descriptionsUpdated,
    ...(incompleteReason ? { incompleteReason } : {}),
    missingSessions: discovery.missingSessions,
    pendingVerification,
    rejectedApprovals,
  });
}
