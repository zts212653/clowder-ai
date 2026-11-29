import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// AGY 1.5.14 stores protobuf trajectory steps under this format. Read only
// the fields with observed delivery meaning, and leave unfamiliar layouts alone.
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const ERROR_MESSAGE = 17;
const GENERIC_TOOL = 132;
const PENDING = 1;
const RUNNING = 2;
const DONE = 3;
const ERROR = 7;
const MAX_STEPS = 32;
const MAX_PAYLOAD = 256 * 1024;
const MAX_METADATA = 16 * 1024;
const STEP_COLUMNS = `idx, step_type, status,
  CASE WHEN length(metadata) <= ${MAX_METADATA} THEN metadata END AS metadata,
  CASE WHEN length(error_details) <= 4096 THEN error_details END AS error_details,
  CASE WHEN step_type IN (${PLANNER_RESPONSE}, ${ERROR_MESSAGE})
    AND length(step_payload) <= ${MAX_PAYLOAD} THEN step_payload END AS payload`;

type StoredStep = {
  idx: number;
  step_type: number;
  status: number;
  metadata: Buffer | null;
  payload: Buffer | null;
  error_details?: Buffer | null;
};

export type AgyCommittedProblem = {
  kind: 'problem';
  stepIndex: number;
  error: string;
  terminal: boolean;
  statusCode?: number;
};

export type AgyCommittedOutput =
  | { kind: 'reply'; stepIndex: number; text: string }
  | { kind: 'tool'; stepIndex: number; name: string; state: 'DONE' | 'ERROR'; error?: string }
  | AgyCommittedProblem;

function varint(bytes: Buffer, offset: number): { value: number; end: number } | undefined {
  let value = 0;
  for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
    const byte = bytes[offset++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return { value, end: offset };
  }
  return undefined;
}

function field(bytes: Buffer | null | undefined, tag: number): Buffer | number | undefined {
  if (!bytes) return undefined;
  let offset = 0;
  while (offset < bytes.length) {
    const key = varint(bytes, offset);
    if (!key || key.value > 0xffffffff || key.value < 8) return undefined;
    offset = key.end;
    const matches = key.value >>> 3 === tag;
    const wireType = key.value & 7;
    if (wireType === 0) {
      const value = varint(bytes, offset);
      if (!value) return undefined;
      if (matches) return Number.isSafeInteger(value.value) ? value.value : undefined;
      offset = value.end;
    } else if (wireType === 2) {
      const size = varint(bytes, offset);
      if (!size || size.value > bytes.length - size.end) return undefined;
      offset = size.end + size.value;
      if (matches) return bytes.subarray(size.end, offset);
    } else if (wireType === 1 || wireType === 5) {
      offset += wireType === 1 ? 8 : 4;
    } else {
      return undefined;
    }
  }
  return undefined;
}

function message(bytes: Buffer | null | undefined, tag: number): Buffer | undefined {
  const value = field(bytes, tag);
  return Buffer.isBuffer(value) ? value : undefined;
}

function text(bytes: Buffer | undefined, tag: number): string | undefined {
  return message(bytes, tag)?.toString('utf8');
}

function matchesStep(row: StoredStep, trajectoryId: string, sessionId: string): boolean {
  const ref = message(row.metadata, 20);
  return text(ref, 1) === trajectoryId && text(ref, 4) === sessionId && (field(ref, 2) ?? 0) === row.idx;
}

function unfinished(row: StoredStep): boolean {
  return row.status === PENDING || row.status === RUNNING;
}

function project(row: StoredStep): AgyCommittedOutput | undefined {
  const stepIndex = row.idx;
  const source = field(row.metadata, 3);
  if (row.step_type === PLANNER_RESPONSE && row.status === DONE && source === 2) {
    const response = text(message(row.payload, 20), 1);
    if (response?.trim()) return { kind: 'reply', stepIndex, text: response };
  }
  if (row.step_type === GENERIC_TOOL && source === 2 && (row.status === DONE || row.status === ERROR)) {
    const name = text(message(row.metadata, 4), 2);
    if (name && /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(name)) {
      const error = row.status === ERROR ? text(row.error_details ?? undefined, 2) : undefined;
      return {
        kind: 'tool',
        stepIndex,
        name,
        state: row.status === DONE ? 'DONE' : 'ERROR',
        ...(error ? { error } : {}),
      };
    }
  }
  if (row.step_type === ERROR_MESSAGE && row.status === DONE && source === 5) {
    const payload = message(row.payload, 24);
    const details = message(payload, 3);
    const error = text(details, 2);
    if (!error || error.length > 4096) return undefined;
    const code = field(details, 7);
    return {
      kind: 'problem',
      stepIndex,
      error,
      terminal: field(payload, 5) === 1 && text(details, 1) === 'Agent execution terminated due to error.',
      ...(typeof code === 'number' && code >= 400 && code <= 599 ? { statusCode: code } : {}),
    };
  }
  return undefined;
}

export function agyNativeStepStorePath(profileHome: string, sessionId: string): string | undefined {
  if (!UUID.test(sessionId)) return undefined;
  return join(profileHome, '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`);
}

export interface AgyCommittedBatch {
  readonly output: readonly AgyCommittedOutput[];
  readonly cursor: number;
  readonly pendingTools: Set<number>;
  readonly failure?: AgyCommittedProblem;
}

/** A consistent read-only snapshot of the live turn. A new user input is a hard stop. */
export async function readAgyCommittedBatch(
  path: string,
  sessionId: string,
  position: {
    inputIndex: number;
    cursor: number;
    openTools: ReadonlySet<number>;
    pendingTools: ReadonlySet<number>;
  },
): Promise<AgyCommittedBatch | undefined> {
  const { inputIndex, openTools } = position;
  let { cursor } = position;
  try {
    if ((await realpath(path)) !== path) return undefined;
    const file = await lstat(path);
    if (!file.isFile() || file.nlink !== 1) return undefined;
    const db = new Database(path, { fileMustExist: true, readonly: true, timeout: 0 });
    try {
      return db.transaction(() => {
        const owners = db.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 2').all() as {
          trajectory_id: string;
          cascade_id: string;
        }[];
        const owner = owners[0];
        if (owners.length !== 1 || !owner || owner.cascade_id !== sessionId || !UUID.test(owner.trajectory_id)) return;
        const match = (row: StoredStep) => matchesStep(row, owner.trajectory_id, sessionId);
        const anchor = db
          .prepare(
            `SELECT idx, step_type, status, metadata FROM steps
               WHERE idx = ? AND step_type = ? AND status = ? AND step_format = 0 AND length(metadata) <= ${MAX_METADATA}`,
          )
          .get(inputIndex, USER_INPUT, DONE) as StoredStep | undefined;
        if (!anchor || !match(anchor)) return;
        const nextInput = db
          .prepare('SELECT idx FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx LIMIT 1')
          .get(inputIndex, USER_INPUT) as { idx: number } | undefined;
        const end = nextInput?.idx ?? Number.MAX_SAFE_INTEGER;
        const rows = openTools.size
          ? (db
              .prepare(
                `SELECT ${STEP_COLUMNS} FROM steps WHERE idx > ? AND idx < ? AND step_format = 0
                   ORDER BY idx LIMIT ${MAX_STEPS}`,
              )
              .all(cursor, end) as StoredStep[])
          : [];
        const output = new Map<number, AgyCommittedOutput>();
        const collect = (row: StoredStep) => {
          const event = project(row);
          if (event) output.set(row.idx, event);
        };
        const selectTool = db.prepare(
          `SELECT ${STEP_COLUMNS} FROM steps WHERE idx = ? AND step_type = ? AND step_format = 0`,
        );
        const readTool = (index: number) => {
          if (index <= inputIndex || index >= end) return undefined;
          const row = selectTool.get(index, GENERIC_TOOL) as StoredStep | undefined;
          return row && match(row) ? row : undefined;
        };
        const pendingTools = new Set(position.pendingTools);
        let checked = 0;
        for (const index of position.pendingTools) {
          if (checked++ === MAX_STEPS) break;
          pendingTools.delete(index);
          const tool = readTool(index);
          if (!tool) continue;
          // Rotate unfinished tools so each poll does bounded work.
          if (unfinished(tool)) pendingTools.add(index);
          else collect(tool);
        }
        for (const row of rows) {
          if (row.step_type === USER_INPUT || !match(row)) break;
          if (unfinished(row)) {
            if (row.step_type !== GENERIC_TOOL) break;
            // Tool rows may stay open while later text is already committed.
            if (!openTools.has(row.idx)) pendingTools.add(row.idx);
          } else collect(row);
          cursor = row.idx;
        }
        let allBlocked = openTools.size > 0 && openTools.size <= MAX_STEPS;
        for (const index of [...openTools].slice(0, MAX_STEPS)) {
          const tool = readTool(index);
          if (tool?.status !== PENDING) allBlocked = false;
          if (tool) collect(tool);
        }
        let failure: AgyCommittedProblem | undefined;
        if (allBlocked && !nextInput && rows.length < MAX_STEPS) {
          const tail = db
            .prepare(`SELECT ${STEP_COLUMNS} FROM steps WHERE idx > ? AND step_format = 0 ORDER BY idx DESC LIMIT 1`)
            .get(inputIndex) as StoredStep | undefined;
          const last = tail && tail.idx <= cursor && match(tail) ? project(tail) : undefined;
          if (
            last?.kind === 'problem' &&
            last.terminal &&
            !db.prepare('SELECT 1 FROM steps WHERE idx > ? AND status = ? LIMIT 1').get(inputIndex, RUNNING)
          ) {
            failure = last;
          }
        }
        return { output: [...output.values()], cursor, pendingTools, failure };
      })();
    } finally {
      db.close();
    }
  } catch {
    // A version mismatch, unavailable snapshot or busy WAL leaves stdout in charge.
    return undefined;
  }
}
