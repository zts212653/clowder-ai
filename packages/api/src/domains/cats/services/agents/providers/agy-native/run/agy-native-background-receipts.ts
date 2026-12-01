import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { AgyToolCall } from '../../agy-stream-json-parser.js';
import type { AgyNativeObservedTurn } from './agy-native-stream.js';

interface ReceiptDatabase {
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
}

export interface AgyNativeBackgroundCommand {
  readonly stepIndex: number;
  readonly taskId: string;
}

function matchingReceipt(
  row: Record<string, unknown>,
  pending: readonly AgyToolCall[],
  sessionId: string,
): AgyNativeBackgroundCommand | null {
  if (typeof row.command_json !== 'string' || typeof row.task_id !== 'string') return null;
  const entry: unknown = JSON.parse(row.command_json);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const command = entry as Record<string, unknown>;
  if (
    command.conversationId !== sessionId ||
    !row.task_id.startsWith(`${sessionId}/`) ||
    /\s/.test(row.task_id) ||
    row.task_id === `${sessionId}/`
  )
    return null;
  const call = pending.find(
    (candidate) => candidate.stepIndex === command.stepIdx && candidate.parameters.CommandLine === command.command,
  );
  return call ? { stepIndex: call.stepIndex, taskId: row.task_id } : null;
}

/** The hook ledger binds a native launch receipt, never a command's final result. */
export function withAgyBackgroundReceipts(observed: AgyNativeObservedTurn, profileHome: string): AgyNativeObservedTurn {
  const pending = observed.turn.toolCalls.filter(
    (call) =>
      call.toolName === 'run_command' &&
      call.state === 'ACTIVE' &&
      !call.completedOnce &&
      call.errorMessage === null &&
      typeof call.parameters.CommandLine === 'string',
  );
  if (!pending.length || observed.turn.anomalies.length) return observed;
  const path = join(profileHome, '.gemini', 'config', '.cat-cafe-command-ledger.sqlite');
  let db: ReceiptDatabase | undefined;
  try {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file?.isFile() || file.isSymbolicLink() || file.nlink !== 1) return observed;
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (path: string, options: { readOnly: boolean }) => ReceiptDatabase;
    };
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT command_json, task_id FROM approved_commands WHERE task_id IS NOT NULL ORDER BY id DESC LIMIT 256',
      )
      .all();
    const matches = new Map<number, Set<string>>();
    for (const row of rows) {
      const receipt = matchingReceipt(row, pending, observed.sessionId);
      if (!receipt) continue;
      const tasks = matches.get(receipt.stepIndex) ?? new Set<string>();
      tasks.add(receipt.taskId);
      matches.set(receipt.stepIndex, tasks);
    }
    const backgroundCommands = [...matches].flatMap(([stepIndex, tasks]) => {
      const taskId = tasks.values().next().value;
      return tasks.size === 1 && taskId ? [{ stepIndex, taskId }] : [];
    });
    return backgroundCommands.length ? { ...observed, backgroundCommands } : observed;
  } catch {
    // Missing/unreadable receipts leave the original unconfirmed warning intact.
    return observed;
  } finally {
    db?.close();
  }
}
