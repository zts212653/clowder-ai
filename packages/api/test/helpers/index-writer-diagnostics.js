import { channel } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import { PerformanceObserver } from 'node:perf_hooks';

const sqliteSource = '2026-03-13 10:38:09 737ae4a34738ffa0c3ff7f9bb18df914dd1cad163f28fd6b6e114a344fe6d618';
const numeric = (value) => (Number.isFinite(value) ? value : null);
const pick = (value, keys) => (value ? Object.fromEntries(keys.map((key) => [key, numeric(value[key])])) : null);
const difference = (before, after) =>
  before && after
    ? Object.fromEntries(
        Object.keys(before).map((key) => [
          key,
          before[key] === null || after[key] === null ? null : after[key] - before[key],
        ]),
      )
    : null;

function observeGc(callback) {
  const collect = (entries) => {
    for (const entry of entries) callback(entry);
  };
  const observer = new PerformanceObserver((list) => collect(list.getEntries()));
  observer.observe({ entryTypes: ['gc'] });
  return { drain: () => collect(observer.takeRecords()), close: () => observer.disconnect() };
}

function linuxThreadSchedule() {
  const [cpuNs, runQueueNs, slices] = readFileSync('/proc/thread-self/schedstat', 'utf8')
    .trim()
    .split(/\s+/)
    .map(Number);
  const status = readFileSync('/proc/thread-self/status', 'utf8');
  const voluntary = Number(status.match(/^voluntary_ctxt_switches:\s+(\d+)/m)?.[1]);
  const involuntary = Number(status.match(/^nonvoluntary_ctxt_switches:\s+(\d+)/m)?.[1]);
  return { cpuNs, runQueueNs, slices, voluntary, involuntary };
}

/** Test-only: no SQL, filesystem reads, resource sampling or logging inside prepare/run wrappers. */
export function createIndexWriterDiagnostics(database, options = {}) {
  const now = options.now ?? (() => performance.now());
  const detailed = options.detailed === true;
  const threadSchedule = options.threadSchedule ?? (process.platform === 'linux' ? linuxThreadSchedule : undefined);
  let observerErrors = 0;
  const safe = (operation) => {
    try {
      return operation();
    } catch {
      observerErrors++;
      return null;
    }
  };
  const resources = () => ({
    cpu: pick(safe(options.cpuUsage ?? (() => process.cpuUsage())), ['user', 'system']),
    threadCpu: pick(safe(options.threadCpuUsage ?? (() => process.threadCpuUsage?.())), ['user', 'system']),
    schedule:
      detailed && threadSchedule
        ? pick(safe(threadSchedule), ['cpuNs', 'runQueueNs', 'slices', 'voluntary', 'involuntary'])
        : null,
    io: pick(safe(options.resourceUsage ?? (() => process.resourceUsage())), [
      'fsRead',
      'fsWrite',
      'voluntaryContextSwitches',
      'involuntaryContextSwitches',
    ]),
  });
  const identity = safe(() =>
    database.prepare('SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId').get(),
  );
  const sqlite = {
    version: /^\d+\.\d+\.\d+$/.test(identity?.version) ? identity.version : null,
    noopSupported: identity?.version === '3.51.3' && identity?.sourceId === sqliteSource,
    sourceId: identity?.sourceId === sqliteSource ? sqliteSource : null,
    pragmas: Object.fromEntries(
      ['synchronous', 'wal_autocheckpoint', 'busy_timeout', 'page_size'].map((key) => [
        key,
        numeric(safe(() => database.pragma(key, { simple: true }))),
      ]),
    ),
  };
  // Same verified 3.51.3 parser as the owned NOOP capability fixture. Unknown
  // mode strings can fall back to PASSIVE: never probe an unverified version.
  // NOOP copies no frames but briefly takes a checkpoint lock; samples are sparse.
  let walSamples = 0;
  const readWal = (phase) => {
    if (!sqlite.noopSupported) return null;
    walSamples++;
    const state = safe(() => database.pragma('main.wal_checkpoint(NOOP)')[0]);
    return state ? { phase, sampledAt: now(), ...pick(state, ['busy', 'log', 'checkpointed']) } : null;
  };
  let phase = 'before-rebuild';
  let baseline = readWal(phase);
  let passageBaselineTaken = false;
  let current;
  let sampleCount = 0;
  let slowWriteCount = 0;
  let worstWrite = null;
  const slowWrites = [];
  const normalWrites = new Map();
  const checkpoints = [];
  const checkpointChannel = channel('cat-cafe.entity-mention-checkpoint');
  const onCheckpoint = ({ busy, log, checkpointed, durationMs }) => {
    const endedAt = now();
    checkpoints.push({ endedAt, durationMs, busy, log, checkpointed });
    if (checkpoints.length > 256) checkpoints.shift();
  };
  if (detailed) checkpointChannel.subscribe(onCheckpoint);
  const gcEntries = [];
  let gcCount = 0;
  let gcMaxMs = 0;
  const overlap = (sample, entry) =>
    Math.max(
      0,
      Math.min(sample.startedAt + sample.elapsedMs, entry.startTime + entry.durationMs) -
        Math.max(sample.startedAt, entry.startTime),
    );
  const gcObserver = safe(() =>
    (options.observeGc ?? observeGc)((entry) => {
      if (!Number.isFinite(entry.startTime) || !Number.isFinite(entry.duration) || entry.duration < 0) return;
      const record = { startTime: entry.startTime, durationMs: entry.duration };
      gcCount++;
      gcMaxMs = Math.max(gcMaxMs, record.durationMs);
      gcEntries.push(record);
      if (gcEntries.length > 256) gcEntries.shift();
      for (const sample of new Set([worstWrite, ...slowWrites, ...normalWrites.values()])) {
        if (sample) sample.gcOverlapMs += overlap(sample, record);
      }
    }),
  );
  const timed = (name, operation) => {
    const began = now();
    try {
      return operation();
    } finally {
      if (current) current.stages[name] += now() - began;
    }
  };
  const ledgerDatabase = new Proxy(database, {
    get(target, key) {
      if (key !== 'prepare') {
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql) => {
        const statement = timed('prepareMs', () => target.prepare(sql));
        return new Proxy(statement, {
          get(stmt, method) {
            if (method === 'run') return (...args) => timed('runMs', () => stmt.run(...args));
            const value = Reflect.get(stmt, method, stmt);
            return typeof value === 'function' ? value.bind(stmt) : value;
          },
        });
      };
    },
  });
  return {
    database: ledgerDatabase,
    beforeWrite(passageCount, readerPinned = false) {
      const capture = detailed && sampleCount < 2048;
      current = {
        readerPinned,
        automatic: capture ? numeric(safe(() => database.pragma('wal_autocheckpoint', { simple: true }))) : null,
        walBefore: capture ? readWal(phase) : baseline,
        walBeforeIsImmediate: capture,
        phase,
        passageCount,
        beforeTransaction: Boolean(database.inTransaction),
        stages: { prepareMs: 0, runMs: 0 },
        beforeResources: resources(),
      };
    },
    afterWrite({ startedAt, elapsedMs }) {
      const after = resources();
      const sample = {
        phase: current.phase,
        passageCount: current.passageCount,
        readerPinned: current.readerPinned,
        automatic: current.automatic,
        startedAt,
        elapsedMs,
        stages: current.stages,
        beforeTransaction: current.beforeTransaction,
        afterTransaction: Boolean(database.inTransaction),
        walBefore: current.walBefore,
        walBeforeIsImmediate: current.walBeforeIsImmediate,
        walAfter: null,
        resources: {
          processCpuUs: difference(current.beforeResources.cpu, after.cpu),
          threadCpuUs: difference(current.beforeResources.threadCpu, after.threadCpu),
          schedule: difference(current.beforeResources.schedule, after.schedule),
          io: difference(current.beforeResources.io, after.io),
        },
        gcOverlapMs: 0,
      };
      current = undefined;
      sampleCount++;
      sample.gcOverlapMs = gcEntries.reduce((total, entry) => total + overlap(sample, entry), 0);
      if (elapsedMs >= 100) {
        slowWriteCount++;
        // Outside the original stopwatch, only on the failure path, bounded.
        if (slowWrites.length < 4) {
          sample.walAfter = readWal(phase);
          slowWrites.push(sample);
        }
      }
      if (detailed && elapsedMs < 100 && normalWrites.size < 8) {
        const key = [sample.phase, sample.automatic, sample.readerPinned].join('/');
        if (!normalWrites.has(key)) {
          sample.walAfter = readWal(phase);
          normalWrites.set(key, sample);
        }
      }
      if (!worstWrite || elapsedMs > worstWrite.elapsedMs) worstWrite = sample;
    },
    phase(next) {
      if (/^[a-z-]{1,40}$/.test(next)) phase = next;
      if (phase === 'thread-passages' && !passageBaselineTaken) {
        passageBaselineTaken = true;
        baseline = readWal(phase);
      }
    },
    summary() {
      safe(() => gcObserver?.drain());
      const withCheckpoints = (sample) =>
        sample && {
          ...sample,
          checkpointOverlaps: checkpoints
            .filter(
              ({ endedAt, durationMs }) =>
                endedAt >= sample.startedAt && endedAt - durationMs <= sample.startedAt + sample.elapsedMs,
            )
            .slice(0, 4),
        };
      return {
        schemaVersion: detailed ? 2 : 1,
        platform: options.platform ?? process.platform,
        sqlite,
        sampleCount,
        slowWriteCount,
        worstWrite: detailed ? withCheckpoints(worstWrite) : worstWrite,
        slowWrites: detailed ? slowWrites.map(withCheckpoints) : slowWrites,
        ...(detailed ? { normalWrites: [...normalWrites.values()].map(withCheckpoints) } : {}),
        gc: { count: gcCount, maxMs: gcMaxMs, retained: gcEntries.length },
        walSamples,
        observerErrors,
        boundary:
          'NOOP briefly locks outside the timed write. Checkpoint overlap measures the child request interval. Thread schedstat runQueueNs measures runnable wait when the runner kernel collects it. I/O counters are process-wide.',
      };
    },
    close() {
      if (detailed) checkpointChannel.unsubscribe(onCheckpoint);
      safe(() => gcObserver?.close());
    },
  };
}
