import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { createSqliteReadDiagnostics } from '../../infrastructure/sqlite-read-diagnostics.js';
import { CatCafeScanner } from './CatCafeScanner.js';
import { checkpointMemoryDatabase } from './checkpoint-memory-database.js';
import { MemoryCueEpisodeStore } from './cue/MemoryCueEpisodeStore.js';
import { EntityRegistryStore } from './EntityRegistry.js';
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
import { describePassageVectorRead } from './native-vector-read-context.js';
import { openVectorGeneration } from './open-vector-generation.js';
import { ProfileReadConflict, recordProfileRead } from './profile/ProfileReadEvidence.js';
import { projectEntityMentions } from './project-entity-mentions.js';
import { publishEntityMentions } from './publish-entity-mentions.js';
import { reconcileVectorGenerationDatabase } from './reconcile-vector-generation.js';
import { repackPassageVectorDatabase } from './repack-passage-vectors.js';
import { lookupShadowRanking, SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import { readTastePullRecallRows } from './taste/taste-pull-recall-rows.js';
import { prepareGenerationInvalidationConnection } from './vector-generation-invalidation.js';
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
  if (job.kind === 'persist-embedded-recall') {
    started();
    const db = new Database(job.dbPath, { fileMustExist: true, timeout: 5_000 });
    try {
      const { persistEmbeddedRecallEvents } = await import('./recall-correlation-hook.js');
      persistEmbeddedRecallEvents(db, ...job.arguments);
    } finally {
      db.close();
    }
    return;
  }
  if (job.kind === 'record-memory-cue') {
    started();
    const db = new Database(job.dbPath, { fileMustExist: true, timeout: 5_000 });
    try {
      db.pragma('foreign_keys = ON');
      const store = new MemoryCueEpisodeStore(db);
      const { receipt } = job;
      return receipt.kind === 'event' ? store.append(receipt.input) : store.appendPreparationRead(receipt.input);
    } finally {
      db.close();
    }
  }
  if (job.kind === 'record-profile-read') {
    started();
    const db = new Database(job.dbPath, { fileMustExist: true, timeout: 5_000 });
    try {
      recordProfileRead(db, job.input);
      return 'recorded';
    } catch (error) {
      if (error instanceof ProfileReadConflict) return 'conflict';
      throw error;
    } finally {
      db.close();
    }
  }
  if (job.kind === 'publish-entity-approval') {
    started();
    const { kind: _kind, dbPath, ...input } = job;
    const db = new Database(dbPath, { fileMustExist: true });
    try {
      db.pragma('busy_timeout = 5000');
      db.pragma('foreign_keys = ON');
      prepareGenerationInvalidationConnection(db);
      const entities = new EntityRegistryStore(db);
      await publishEntityMentions(db, dbPath, input, () => {
        if (input.operation === 'entities') entities.upsert(input.entities, input.context);
        else entities.resolveConflict(input.incoming, input.resolution, input.context);
      });
    } finally {
      db.close();
    }
    return;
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
        const sourceRevision = job.observeSourceRevision
          ? db.prepare('SELECT revision FROM memory_source_revision WHERE id=1').pluck().get()
          : undefined;
        const result = await store.searchWithMeta(job.query, job.options);
        return { result, shadow: lookupShadowRanking(result.items.map((item) => item.anchor)), sourceRevision };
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
  process.stderr.write(memoryProcessStderrBoundary(message.stderrToken, message.id, 'begin'));
  let readWindow: FileVectorReadWindowSnapshot | undefined;
  const finish = (result: Extract<ChildMessage, { type: 'result' }>) => {
    process.stderr.write(memoryProcessStderrBoundary(message.stderrToken, message.id, 'end'));
    send({ ...result, ...(readWindow ? { readWindow } : {}) });
  };
  void execute(
    message.job,
    () => send({ type: 'started', id: message.id, pid: process.pid, ...(readWindow ? { readWindow } : {}) }),
    (diagnostic) => {
      try {
        send({ type: 'read-diagnostic', id: message.id, diagnostic });
      } catch {
        /* Optional witness. */
      }
    },
    (snapshot) => {
      readWindow = snapshot;
    },
    () =>
      new Promise<void>((resolve, reject) => {
        if (!process.connected) return reject(new Error('Message vector control channel disconnected'));
        process.send?.({ type: 'message-vectors-started', id: message.id } satisfies ChildMessage, (error) =>
          error ? reject(error) : resolve(),
        );
      }),
  ).then(
    (value) => finish({ type: 'result', id: message.id, value }),
    (error) => finish({ type: 'result', id: message.id, error: encodeProcessError(error) }),
  );
});
process.on('disconnect', () => process.exit(0));
