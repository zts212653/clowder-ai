import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isRecord,
  type LinkedToolUseCall,
  linkedItemEstablishesCausality,
  readLinkedToolUseCalls,
  type ToolUseMatterItem,
} from './backfill-watcher-matter-parser.js';
import type {
  VerifiedWatcherRequestProof,
  WatcherBackfillCandidateMeta,
  WatcherBackfillExecutionLookup,
  WatcherBackfillExecutionRecord,
  WatcherBackfillMissingSession,
  WatcherBackfillPanelLedger,
  WatcherBackfillPanelRound,
  WatcherBackfillSessionLookup,
  WatcherBackfillSessionRecord,
} from './backfill-watcher-matter-types.js';

interface CandidateSessionDir {
  threadId: string;
  catId: string;
  sessionId: string;
  filePaths: string[];
}

interface ClassifiedSession extends CandidateSessionDir {
  isWatcher: boolean;
  session: WatcherBackfillSessionRecord | null;
}

interface ReadErrorTracker {
  errors: string[];
  catIds: Set<string>;
  global: boolean;
}

interface PanelWatcherEvidence {
  panelSessionIds: Set<string>;
  panelInvocationIds: Set<string>;
  panelSessions: WatcherBackfillMissingSession[];
}

export type HardEvidenceDiscoveryResult =
  | { status: 'unavailable'; reason: 'transcript_dir_unavailable' }
  | {
      status: 'ready';
      verified: Map<string, VerifiedWatcherRequestProof>;
      incompleteReason?: 'missing_known_watcher_sessions' | 'transcript_read_error';
      missingSessions: WatcherBackfillMissingSession[];
      readErrors: string[];
    };

const SESSION_LOOKUP_CONCURRENCY = 16;

function isNotFoundError(error: unknown): boolean {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function recordReadError(tracker: ReadErrorTracker, path: string, error: unknown, catId?: string): void {
  const message = error instanceof Error ? error.message : String(error);
  tracker.errors.push(`${path}: ${message}`);
  if (catId) tracker.catIds.add(catId);
  else tracker.global = true;
}

function recordRoundMembers(
  round: WatcherBackfillPanelRound,
  panelSessionIds: Set<string>,
  panelInvocationIds: Set<string>,
  panelSessionMap: Map<string, WatcherBackfillMissingSession>,
): void {
  for (const member of round.members) {
    if (member.sessionId) {
      panelSessionIds.add(member.sessionId);
      const sessionKey = `${round.threadId}\0${member.catId}\0${member.sessionId}`;
      if (!panelSessionMap.has(sessionKey)) {
        panelSessionMap.set(sessionKey, {
          threadId: round.threadId,
          catId: member.catId,
          sessionId: member.sessionId,
        });
      }
    }
    if (member.invocationId) panelInvocationIds.add(member.invocationId);
  }
}

async function readPanelWatcherEvidence(
  ledger: WatcherBackfillPanelLedger | undefined,
  ownerUserId: string,
): Promise<PanelWatcherEvidence> {
  const panelSessionIds = new Set<string>();
  const panelInvocationIds = new Set<string>();
  const panelSessionMap = new Map<string, WatcherBackfillMissingSession>();
  if (!ledger) return { panelSessionIds, panelInvocationIds, panelSessions: [] };
  const seenRounds = new Set<string>();
  const pageSize = 500;
  let until: number | undefined;
  for (;;) {
    const rounds = await ledger.list({
      userId: ownerUserId,
      ...(until !== undefined ? { until } : {}),
      limit: pageSize,
    });
    const fresh = rounds.filter((round) => round.userId === ownerUserId && !seenRounds.has(round.roundId));
    for (const round of fresh) {
      seenRounds.add(round.roundId);
      recordRoundMembers(round, panelSessionIds, panelInvocationIds, panelSessionMap);
    }
    if (rounds.length < pageSize || fresh.length === 0) break;
    until = Math.min(...fresh.map((round) => round.createdAt)) - 1;
  }
  return { panelSessionIds, panelInvocationIds, panelSessions: [...panelSessionMap.values()] };
}

async function safeReadDir(
  dirPath: string,
  readErrors: ReadErrorTracker,
  catId?: string,
): Promise<Array<{ name: string; isDirectory(): boolean }>> {
  try {
    return await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (!isNotFoundError(error)) recordReadError(readErrors, dirPath, error, catId);
    return [];
  }
}

async function findRecentSessionFiles(
  sessionDir: string,
  cutoffMs: number,
  forceInclude: boolean,
  readErrors: ReadErrorTracker,
  catId: string,
): Promise<string[]> {
  const paths: string[] = [];
  for (const filename of ['events.jsonl', 'events.live.jsonl']) {
    const full = join(sessionDir, filename);
    try {
      const info = await stat(full);
      if (info.isFile() && (forceInclude || cutoffMs === 0 || info.mtimeMs >= cutoffMs)) paths.push(full);
    } catch (error) {
      if (!isNotFoundError(error)) recordReadError(readErrors, full, error, catId);
    }
  }
  return paths;
}

async function listCatSessionDirs(
  threadsRoot: string,
  threadId: string,
  catId: string,
  cutoffMs: number,
  panelSessionIds: ReadonlySet<string>,
  readErrors: ReadErrorTracker,
): Promise<CandidateSessionDir[]> {
  const sessionsRoot = join(threadsRoot, threadId, catId, 'sessions');
  const results: CandidateSessionDir[] = [];
  for (const sessEnt of await safeReadDir(sessionsRoot, readErrors, catId)) {
    if (!sessEnt.isDirectory()) continue;
    const filePaths = await findRecentSessionFiles(
      join(sessionsRoot, sessEnt.name),
      cutoffMs,
      panelSessionIds.has(sessEnt.name),
      readErrors,
      catId,
    );
    if (filePaths.length > 0) results.push({ threadId, catId, sessionId: sessEnt.name, filePaths });
  }
  return results;
}

async function listThreadCandidateSessions(
  threadsRoot: string,
  threadId: string,
  candidateCatIds: ReadonlySet<string>,
  cutoffMs: number,
  panelSessionIds: ReadonlySet<string>,
  readErrors: ReadErrorTracker,
): Promise<CandidateSessionDir[]> {
  const results: CandidateSessionDir[] = [];
  for (const catEnt of await safeReadDir(join(threadsRoot, threadId), readErrors)) {
    if (!catEnt.isDirectory() || !candidateCatIds.has(catEnt.name)) continue;
    results.push(
      ...(await listCatSessionDirs(threadsRoot, threadId, catEnt.name, cutoffMs, panelSessionIds, readErrors)),
    );
  }
  return results;
}

async function listRecentCandidateSessions(
  transcriptDataDir: string,
  candidateCatIds: ReadonlySet<string>,
  minRecordedAt: number,
  panelSessionIds: ReadonlySet<string>,
  readErrors: ReadErrorTracker,
): Promise<CandidateSessionDir[] | null> {
  const threadsRoot = join(transcriptDataDir, 'threads');
  let threadEntries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    threadEntries = await readdir(threadsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const cutoffMs = minRecordedAt > 0 ? minRecordedAt - 60_000 : 0;
  const threadIds = threadEntries.filter((ent) => ent.isDirectory()).map((ent) => ent.name);
  const discovered: CandidateSessionDir[] = [];
  for (let offset = 0; offset < threadIds.length; offset += 32) {
    const batch = threadIds.slice(offset, offset + 32);
    const pages = await Promise.all(
      batch.map((threadId) =>
        listThreadCandidateSessions(threadsRoot, threadId, candidateCatIds, cutoffMs, panelSessionIds, readErrors),
      ),
    );
    for (const page of pages) discovered.push(...page);
  }
  return discovered;
}

function findMissingKnownWatcherSessions(
  panelSessions: readonly WatcherBackfillMissingSession[],
  discovered: readonly CandidateSessionDir[],
  candidateCatIds: ReadonlySet<string>,
): WatcherBackfillMissingSession[] {
  const foundKeys = new Set(discovered.map((item) => `${item.threadId}\0${item.catId}\0${item.sessionId}`));
  return panelSessions.filter(
    (item) => candidateCatIds.has(item.catId) && !foundKeys.has(`${item.threadId}\0${item.catId}\0${item.sessionId}`),
  );
}

async function classifySessions(
  candidates: readonly CandidateSessionDir[],
  ownerUserId: string,
  sessions: WatcherBackfillSessionLookup,
  panelSessionIds: ReadonlySet<string>,
): Promise<{ watcherSessions: ClassifiedSession[]; nonWatcherSessions: ClassifiedSession[] }> {
  const watcherSessions: ClassifiedSession[] = [];
  const nonWatcherSessions: ClassifiedSession[] = [];
  for (let offset = 0; offset < candidates.length; offset += SESSION_LOOKUP_CONCURRENCY) {
    const batch = candidates.slice(offset, offset + SESSION_LOOKUP_CONCURRENCY);
    const resolved = await Promise.all(
      batch.map(async (item): Promise<ClassifiedSession> => {
        const record = await sessions.get(item.sessionId);
        if (!record) return { ...item, isWatcher: panelSessionIds.has(item.sessionId), session: null };
        const isWatcher =
          record.sessionPurpose === 'watcher' &&
          record.userId === ownerUserId &&
          record.catId === item.catId &&
          record.threadId === item.threadId;
        return { ...item, isWatcher, session: record };
      }),
    );
    for (const item of resolved) (item.isWatcher ? watcherSessions : nonWatcherSessions).push(item);
  }
  return { watcherSessions, nonWatcherSessions };
}

function executionMatchesWatcherScope(
  execution: WatcherBackfillExecutionRecord,
  catId: string,
  threadId: string,
): boolean {
  return (
    execution.executionKind === 'watcher' &&
    (execution.catId === undefined || execution.catId === catId) &&
    (execution.threadId === undefined || execution.threadId === threadId)
  );
}

function buildWatcherProof(
  item: ClassifiedSession,
  execution: WatcherBackfillExecutionRecord | null,
  invocationId: string | undefined,
  panelInvocationIds: ReadonlySet<string>,
): VerifiedWatcherRequestProof['proof'] | null {
  const proof = {
    sessionPurpose: item.session?.sessionPurpose === 'watcher',
    executionKind: execution?.executionKind === 'watcher',
    panelLedger: Boolean(invocationId && panelInvocationIds.has(invocationId)),
  };
  return proof.sessionPurpose || proof.executionKind || proof.panelLedger ? proof : null;
}

function admitSingleWatcherItem(params: {
  call: LinkedToolUseCall;
  item: ToolUseMatterItem;
  sessionItem: ClassifiedSession;
  execution: WatcherBackfillExecutionRecord | null;
  executionWrongScope: boolean;
  candidates: ReadonlyMap<string, WatcherBackfillCandidateMeta>;
  panelInvocationIds: ReadonlySet<string>;
  verified: Map<string, VerifiedWatcherRequestProof>;
  rejected: Set<string>;
}): void {
  const { call, item, sessionItem, execution, executionWrongScope, candidates, panelInvocationIds } = params;
  const requestId = item.requestId ?? item.resultRequestId;
  if (!requestId) return;
  const actorKey = `cat:${sessionItem.catId}`;
  const key = `${actorKey}\0${requestId}`;
  const candidate = candidates.get(key);
  if (!candidate || params.rejected.has(key)) return;
  if (executionWrongScope) {
    params.rejected.add(key);
    params.verified.delete(key);
    return;
  }
  if (!linkedItemEstablishesCausality(call, item, candidate, execution)) return;
  const proof = buildWatcherProof(sessionItem, execution, call.invocationId, panelInvocationIds);
  if (!proof || params.verified.has(key)) return;
  params.verified.set(key, {
    actorKey,
    requestId,
    sessionId: sessionItem.sessionId,
    threadId: sessionItem.threadId,
    ...(call.invocationId ? { invocationId: call.invocationId } : {}),
    proof,
  });
}

async function evaluateWatcherLinkedCall(params: {
  call: LinkedToolUseCall;
  sessionItem: ClassifiedSession;
  candidates: ReadonlyMap<string, WatcherBackfillCandidateMeta>;
  panelInvocationIds: ReadonlySet<string>;
  lookupExecution: (invocationId: string) => Promise<WatcherBackfillExecutionRecord | null>;
  verified: Map<string, VerifiedWatcherRequestProof>;
  rejected: Set<string>;
}): Promise<void> {
  const execution = params.call.invocationId ? await params.lookupExecution(params.call.invocationId) : null;
  const executionWrongScope = Boolean(
    execution && !executionMatchesWatcherScope(execution, params.sessionItem.catId, params.sessionItem.threadId),
  );
  for (const item of params.call.items) {
    admitSingleWatcherItem({ ...params, item, execution, executionWrongScope });
  }
}

function dropConflictsForCall(
  actorKey: string,
  call: LinkedToolUseCall,
  execution: WatcherBackfillExecutionRecord | null,
  candidates: ReadonlyMap<string, WatcherBackfillCandidateMeta>,
  verified: Map<string, VerifiedWatcherRequestProof>,
): void {
  for (const item of call.items) {
    const requestId = item.requestId ?? item.resultRequestId;
    if (!requestId) continue;
    const key = `${actorKey}\0${requestId}`;
    const candidate = candidates.get(key);
    if (!candidate || !verified.has(key)) continue;
    if (linkedItemEstablishesCausality(call, item, candidate, execution)) verified.delete(key);
  }
}

async function scanNonWatcherSessionFile(params: {
  filePath: string;
  ownerUserId: string;
  sessionItem: ClassifiedSession;
  candidates: ReadonlyMap<string, WatcherBackfillCandidateMeta>;
  lookupExecution: (invocationId: string) => Promise<WatcherBackfillExecutionRecord | null>;
  verified: Map<string, VerifiedWatcherRequestProof>;
  readErrors: ReadErrorTracker;
}): Promise<void> {
  const { filePath, ownerUserId, sessionItem, candidates, lookupExecution, verified, readErrors } = params;
  const actorKey = `cat:${sessionItem.catId}`;
  const calls = await readLinkedToolUseCalls(filePath, ownerUserId, sessionItem.catId, sessionItem.threadId, (err) =>
    recordReadError(readErrors, filePath, err, sessionItem.catId),
  );
  for (const call of calls) {
    const execution = call.invocationId ? await lookupExecution(call.invocationId) : null;
    dropConflictsForCall(actorKey, call, execution, candidates, verified);
  }
}

async function dropConflictingNonWatcherClaims(params: {
  ownerUserId: string;
  nonWatcherSessions: readonly ClassifiedSession[];
  candidates: ReadonlyMap<string, WatcherBackfillCandidateMeta>;
  lookupExecution: (invocationId: string) => Promise<WatcherBackfillExecutionRecord | null>;
  verified: Map<string, VerifiedWatcherRequestProof>;
  readErrors: ReadErrorTracker;
}): Promise<void> {
  if (params.verified.size === 0) return;
  const matchedCatIds = new Set([...params.verified.values()].map((entry) => entry.actorKey.slice('cat:'.length)));
  for (const sessionItem of params.nonWatcherSessions) {
    if (!matchedCatIds.has(sessionItem.catId)) continue;
    for (const filePath of sessionItem.filePaths) {
      await scanNonWatcherSessionFile({ ...params, filePath, sessionItem });
    }
  }
}

function holdBackUnverifiedClaimsForReadErrors(
  verified: Map<string, VerifiedWatcherRequestProof>,
  readErrors: ReadErrorTracker,
): void {
  if (readErrors.global) {
    verified.clear();
    return;
  }
  if (readErrors.catIds.size === 0) return;
  for (const [key, proof] of verified) {
    if (readErrors.catIds.has(proof.actorKey.slice('cat:'.length))) verified.delete(key);
  }
}

/**
 * Discover historical watcher Matter writes strictly from hard system evidence (`sessionPurpose === 'watcher'`,
 * `executionKind === 'watcher'`, `WatcherPanelLedger`), binding each `tool_use` + paired `tool_result` to the
 * committed write's causality and payload, and holding back attributions when conflict scans hit read errors.
 */
export async function findHardVerifiedWatcherMatterRequests(input: {
  ownerUserId: string;
  transcriptDataDir: string;
  candidates: ReadonlyMap<string, WatcherBackfillCandidateMeta>;
  candidateCatIds: ReadonlySet<string>;
  minRecordedAt: number;
  sessions: WatcherBackfillSessionLookup;
  executions: WatcherBackfillExecutionLookup;
  watcherPanelLedger?: WatcherBackfillPanelLedger;
}): Promise<HardEvidenceDiscoveryResult> {
  const { panelSessionIds, panelInvocationIds, panelSessions } = await readPanelWatcherEvidence(
    input.watcherPanelLedger,
    input.ownerUserId,
  );
  const readErrors: ReadErrorTracker = { errors: [], catIds: new Set(), global: false };
  const recent = await listRecentCandidateSessions(
    input.transcriptDataDir,
    input.candidateCatIds,
    input.minRecordedAt,
    panelSessionIds,
    readErrors,
  );
  if (recent === null) return { status: 'unavailable', reason: 'transcript_dir_unavailable' };
  const missingSessions = findMissingKnownWatcherSessions(panelSessions, recent, input.candidateCatIds);
  const { watcherSessions, nonWatcherSessions } = await classifySessions(
    recent,
    input.ownerUserId,
    input.sessions,
    panelSessionIds,
  );
  const verified = new Map<string, VerifiedWatcherRequestProof>();
  const rejected = new Set<string>();
  const executionCache = new Map<string, WatcherBackfillExecutionRecord | null>();
  const lookupExecution = async (invocationId: string): Promise<WatcherBackfillExecutionRecord | null> => {
    if (executionCache.has(invocationId)) return executionCache.get(invocationId) ?? null;
    const record = await input.executions.get(invocationId);
    executionCache.set(invocationId, record);
    return record;
  };
  for (const sessionItem of watcherSessions) {
    for (const filePath of sessionItem.filePaths) {
      const calls = await readLinkedToolUseCalls(
        filePath,
        input.ownerUserId,
        sessionItem.catId,
        sessionItem.threadId,
        (err) => recordReadError(readErrors, filePath, err, sessionItem.catId),
      );
      for (const call of calls) {
        await evaluateWatcherLinkedCall({
          call,
          sessionItem,
          candidates: input.candidates,
          panelInvocationIds,
          lookupExecution,
          verified,
          rejected,
        });
      }
    }
  }
  await dropConflictingNonWatcherClaims({
    ownerUserId: input.ownerUserId,
    nonWatcherSessions,
    candidates: input.candidates,
    lookupExecution,
    verified,
    readErrors,
  });
  // If any transcript read failed for a cat (or globally), conflict detection is incomplete: hold back those claims.
  holdBackUnverifiedClaimsForReadErrors(verified, readErrors);
  const incompleteReason =
    missingSessions.length > 0
      ? 'missing_known_watcher_sessions'
      : readErrors.errors.length > 0
        ? 'transcript_read_error'
        : undefined;
  return {
    status: 'ready',
    verified,
    ...(incompleteReason ? { incompleteReason } : {}),
    missingSessions,
    readErrors: readErrors.errors,
  };
}
