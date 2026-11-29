import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { createSqliteReadDiagnostics } from '../../infrastructure/sqlite-read-diagnostics.js';
import { CatCafeScanner } from './CatCafeScanner.js';
import { checkpointMemoryDatabase } from './checkpoint-memory-database.js';
import { type FileVectorReadWindowSnapshot, prepareFileVectorReadWindow } from './file-vector-read-window.js';
import { GenericRepoScanner } from './GenericRepoScanner.js';
import type { EmbedModelInfo, IEmbeddingService } from './interfaces.js';
import { memoryProcessStderrBoundary } from './memory-process-diagnostics.js';
import {
  type ChildMessage,
  type EmbeddingSnapshot,
  encodeProcessError,
  type MemoryProcessJob,
  type ParentMessage,
} from './memory-process-protocol.js';
import type { MemoryReadDiagnostic } from './memory-read-execution.js';
import { maintainMessageHanBatch } from './message-han-index.js';
import { describePassageVectorRead } from './native-vector-read-context.js';
import { openEvidenceDatabase } from './open-evidence-database.js';
import { openVectorGeneration } from './open-vector-generation.js';
import { projectEntityMentions } from './project-entity-mentions.js';
import { reconcileVectorGenerationDatabase } from './reconcile-vector-generation.js';
import { repackPassageVectorDatabase } from './repack-passage-vectors.js';
import { lookupShadowRanking, SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import { readTastePullRecallRows } from './taste/taste-pull-recall-rows.js';
import { readPendingVectorSources } from './vector-generation-pending.js';
import { inspectVectorGeneration } from './vector-generation-readiness.js';
import { describeVectorSearchFailure } from './vector-search-degrade-report.js';

let rpcSequence = 0;
const pending = new Map<number, { resolve(value: Extract<ParentMessage, { type: 'embedding-result' }>): void }>();
function send(message: ChildMessage) {
  if (process.connected) process.send?.(message);
}
function embeddingProxy(snapshot: EmbeddingSnapshot): IEmbeddingService {
  let ready = snapshot.ready;
  let model: EmbedModelInfo = snapshot.model;
  async function call(method: 'load' | 'reprobeIfNeeded' | 'embed', texts?: string[]) {
    const id = ++rpcSequence;
    const result = await new Promise<Extract<ParentMessage, { type: 'embedding-result' }>>((resolve) => {
      pending.set(id, { resolve });
      send({ type: 'embedding', id, method, texts });
    });
    ready = result.ready;
    if (result.model) model = result.model;
    if (result.error) throw Object.assign(new Error(result.error.message), { name: result.error.name });
    return result.value;
  }
  return {
    load: async () => {
      await call('load');
    },
    reprobeIfNeeded: async () => {
      await call('reprobeIfNeeded');
    },
    embed: async (texts) => (await call('embed', texts)) as Float32Array[],
    isReady: () => ready,
    getModelInfo: () => model,
    dispose() {},
  };
}

function prepareVectorReadQuery(
  job: MemoryProcessJob,
  db: Database.Database,
  observe: (snapshot: FileVectorReadWindowSnapshot) => void,
) {
  if (job.kind !== 'search' && job.kind !== 'message-search') return;
  return job.embedding?.passages ? prepareFileVectorReadWindow(db, undefined, observe) : undefined;
}

async function execute(
  job: MemoryProcessJob,
  started: () => void,
  report: (event: MemoryReadDiagnostic) => void,
  observeWindow: (snapshot: FileVectorReadWindowSnapshot) => void,
  vectorStarted: () => Promise<void>,
): Promise<unknown> {
  if (job.kind === 'schema-initialize') {
    started();
    const db = openEvidenceDatabase(job.dbPath, 'schema');
    db.close();
    return;
  }
  if (job.kind === 'message-han-batch') {
    const db = new Database(job.dbPath, { fileMustExist: true, timeout: 50 });
    try {
      started();
      return maintainMessageHanBatch(db);
    } finally {
      db.close();
    }
  }
  if (job.kind === 'scan') {
    started();
    const scanner = job.scanner === 'cat-cafe' ? new CatCafeScanner(job.excludes) : new GenericRepoScanner();
    return job.singlePath ? scanner.parseSingle(job.singlePath, job.root) : scanner.discover(job.root, job.options);
  }
  if (job.kind === 'taste-recall-read') {
    const db = new Database(job.dbPath, { readonly: true, fileMustExist: true });
    try {
      started();
      return readTastePullRecallRows(db);
    } finally {
      db.close();
    }
  }
  if (job.kind === 'checkpoint') {
    started();
    return checkpointMemoryDatabase(job.dbPath);
  }
  if (job.kind === 'vector-repack') {
    started();
    return repackPassageVectorDatabase(job.dbPath, job.generationId);
  }
  if (job.kind === 'vector-generation-reconcile') {
    started();
    return reconcileVectorGenerationDatabase(job.dbPath, job.generationId);
  }
  const readJob = job.kind === 'message-search';
  if (readJob) report({ phase: 'database-initialization' });
  const store = new SqliteEvidenceStore(job.dbPath, undefined, {
    workerMode: 'read',
    onVectorSearchDegrade: (degrade) => report({ phase: 'vector-degrade', degrade }),
    ...(job.kind === 'message-search' && (job.options.mode ?? 'hybrid') === 'hybrid'
      ? { onMessageVectorStart: vectorStarted }
      : {}),
    ...(job.kind === 'search' ? { sourceRoot: job.sourceRoot, sourceRef: job.sourceRef } : {}),
  });
  await store.initialize();
  let detachReadDiagnostics: (() => void) | undefined;
  try {
    const db = store.getDb();
    // Only a killable read-pool child may map file-backed vector reads.
    let readWindow: FileVectorReadWindowSnapshot | undefined;
    const recordWindow = (snapshot: FileVectorReadWindowSnapshot) => {
      readWindow = snapshot;
      observeWindow(snapshot);
    };
    if (job.kind === 'search' || job.kind === 'message-search')
      recordWindow({
        prepared: false,
        active: null,
        reason: 'not_configured',
        cleanup: null,
        counters: null,
        preload: null,
      });
    const readVectorQuery = prepareVectorReadQuery(job, db, recordWindow);
    // Register existing vec0 tables; this does not create/migrate or mutate them.
    try {
      sqliteVec.load(db);
    } catch {
      /* vec0 remains an optional accelerator */
    }
    if (readJob)
      detachReadDiagnostics = createSqliteReadDiagnostics({
        onSlowRead() {},
        maxReports: 20,
        describeNativeRead: describePassageVectorRead,
        onReadStarted: (sql) =>
          report({ phase: 'sql-start', sql, ...(sql.native && readWindow ? { readWindow } : {}) }),
        onReadFinished: (sql) => report({ phase: 'sql-finish', sql }),
      })(db);
    started();
    switch (job.kind) {
      case 'vector-generation-read':
        return job.operation === 'coverage'
          ? inspectVectorGeneration(db, job.model, { allowBuilding: job.allowBuilding })
          : readPendingVectorSources(db, job.model, job.limit);
      case 'search':
      case 'message-search': {
        for (const key of Object.keys(process.env))
          if (key.startsWith('F163_') || key.startsWith('F200_')) delete process.env[key];
        Object.assign(process.env, job.flags);
        if (job.embedding?.ready && job.options?.mode !== 'lexical') {
          try {
            const backend = openVectorGeneration(db, job.embedding.model, {
              readQuery: readVectorQuery,
              passages: job.embedding.passages,
            });
            store.setEmbedDeps({
              embedding: embeddingProxy(job.embedding),
              mode: job.embedding.mode,
              vectorStore: backend.vectorStore,
              ...(job.embedding.passages ? { passageVectorStore: backend.passageVectorStore } : {}),
            });
          } catch (error) {
            // An absent, unknown or retired accelerator cannot suppress the canonical lexical read.
            // A search that asked for vectors still gets to know why it did not get them.
            const requested = job.options?.mode ?? (job.kind === 'message-search' ? 'hybrid' : 'lexical');
            if (requested !== 'lexical')
              report({
                phase: 'vector-degrade',
                degrade: describeVectorSearchFailure('vector_generation_open', error),
              });
          }
        }
        if (job.kind === 'message-search')
          return await store.searchMessagePassages(job.query, {
            ...job.options,
            onCandidateAudit: (candidateAudit) => {
              try {
                report({ phase: 'candidate-audit', candidateAudit });
              } catch {
                /* This bounded report shares the existing read-diagnostic transport. */
              }
            },
            onCjkRead: (cjk) => {
              try {
                report({ phase: 'cjk-read', cjk });
              } catch {
                /* Private IPC is optional. */
              }
            },
          });
        const result = await store.searchWithMeta(job.query, job.options);
        return { result, shadow: lookupShadowRanking(result.items.map((item) => item.anchor)) };
      }
      case 'project-mentions':
        return projectEntityMentions(db, job.stagingPath, job);
    }
  } finally {
    detachReadDiagnostics?.();
    store.close();
  }
}

process.on('message', (message: ParentMessage) => {
  if (message.type === 'embedding-result') {
    pending.get(message.id)?.resolve(message);
    pending.delete(message.id);
    return;
  }
  const receivedAt = performance.now();
  process.stderr.write(memoryProcessStderrBoundary(message.stderrToken, message.id, 'begin'));
  let readWindow: FileVectorReadWindowSnapshot | undefined;
  const report = (diagnostic: MemoryReadDiagnostic) => {
    try {
      send({ type: 'read-diagnostic', id: message.id, diagnostic });
    } catch {
      /* Optional witness. */
    }
  };
  const finish = (result: Extract<ChildMessage, { type: 'result' }>) => {
    if (message.job.kind === 'message-search')
      report({ phase: 'result-ready', workerElapsedMs: performance.now() - receivedAt });
    process.stderr.write(memoryProcessStderrBoundary(message.stderrToken, message.id, 'end'));
    send({ ...result, ...(readWindow ? { readWindow } : {}) });
  };
  void execute(
    message.job,
    () => send({ type: 'started', id: message.id, pid: process.pid, ...(readWindow ? { readWindow } : {}) }),
    report,
    (snapshot) => {
      readWindow = snapshot;
      if (message.job.kind === 'message-search' && snapshot.active && snapshot.cleanup !== null)
        report({
          phase: 'read-window-finished',
          readWindow: snapshot,
          workerElapsedMs: performance.now() - receivedAt,
        });
    },
    () =>
      new Promise<void>((resolve, reject) => {
        if (!process.connected) return reject(new Error('Message vector control channel disconnected'));
        process.send?.(
          {
            type: 'message-vectors-started',
            id: message.id,
            workerElapsedMs: performance.now() - receivedAt,
          } satisfies ChildMessage,
          (error) => (error ? reject(error) : resolve()),
        );
      }),
  ).then(
    (value) => finish({ type: 'result', id: message.id, value }),
    (error) => finish({ type: 'result', id: message.id, error: encodeProcessError(error) }),
  );
});
process.on('disconnect', () => process.exit(0));
