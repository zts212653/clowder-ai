import type { ProcessRow } from './host-readings.js';

/** ps `lstart` has one-second resolution. */
export const START_SLACK_MS = 1_000;

export const processIdentity = (row: ProcessRow) => `${row.pid}@${row.startedAt}`;
export const startedAtMs = (row: ProcessRow) => Date.parse(row.startedAt);

export interface TreeProcess {
  identity: string;
  pid: number;
  /** The bound or discovered root this process lives under. */
  rootPid: number;
  startedMs: number;
}

/**
 * Every live process under one of `roots` (each root included), with its nearest root. Tool
 * subprocesses of a cat (git push, curl) are under its root and count for its turn.
 */
export function processesUnder(table: ReadonlyMap<number, ProcessRow>, roots: ReadonlySet<number>): TreeProcess[] {
  const rootOf = new Map<number, number | null>();
  const resolve = (pid: number): number | null => {
    const path: number[] = [];
    let cursor: number | undefined = pid;
    let found: number | null = null;
    while (cursor !== undefined && cursor > 1 && path.length < 64) {
      const known = rootOf.get(cursor);
      if (known !== undefined) {
        found = known;
        break;
      }
      path.push(cursor);
      if (roots.has(cursor)) {
        found = cursor;
        break;
      }
      cursor = table.get(cursor)?.ppid;
    }
    for (const step of path) rootOf.set(step, found);
    return found;
  };
  const processes: TreeProcess[] = [];
  for (const row of table.values()) {
    const rootPid = resolve(row.pid);
    if (rootPid !== null) {
      processes.push({ identity: processIdentity(row), pid: row.pid, rootPid, startedMs: startedAtMs(row) });
    }
  }
  return processes;
}
