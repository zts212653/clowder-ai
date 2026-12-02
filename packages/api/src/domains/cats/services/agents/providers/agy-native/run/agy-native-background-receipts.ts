import { lstatSync, readFileSync, realpathSync } from 'node:fs';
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

interface ApprovedPendingCommand {
  readonly stepIndex: number;
  readonly executedCommand: string;
  readonly taskId: string | null;
}

function ownsTaskId(taskId: unknown, sessionId: string): taskId is string {
  return (
    typeof taskId === 'string' && taskId.startsWith(`${sessionId}/`) && !/\s/.test(taskId) && taskId !== `${sessionId}/`
  );
}

function matchingCommand(
  row: Record<string, unknown>,
  pending: readonly AgyToolCall[],
  sessionId: string,
): ApprovedPendingCommand | null {
  if (typeof row.command_json !== 'string') return null;
  const entry: unknown = JSON.parse(row.command_json);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const command = entry as Record<string, unknown>;
  if (command.conversationId !== sessionId || (row.task_id !== null && !ownsTaskId(row.task_id, sessionId)))
    return null;
  const call = pending.find(
    (candidate) => candidate.stepIndex === command.stepIdx && candidate.parameters.CommandLine === command.command,
  );
  const executedCommand = command.executedCommand ?? command.command;
  return call && typeof executedCommand === 'string'
    ? { stepIndex: call.stepIndex, executedCommand, taskId: row.task_id as string | null }
    : null;
}

function physicalReceiptFile(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  return file?.isFile() && file.nlink === 1 && realpathSync(path) === path ? file : null;
}

function transcriptReceipts(
  profileHome: string,
  sessionId: string,
  commands: readonly ApprovedPendingCommand[],
): AgyNativeBackgroundCommand[] {
  const path = join(profileHome, '.gemini/antigravity-cli/brain', sessionId, '.system_generated/logs/transcript.jsonl');
  const file = physicalReceiptFile(path);
  if (!file || file.size > 16 * 1024 * 1024) return [];
  const receipts: AgyNativeBackgroundCommand[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.includes('task id:')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      // The CLI may still be appending the last line at a result boundary.
      continue;
    }
    if (
      entry?.type !== 'GENERIC' ||
      entry.source !== 'MODEL' ||
      entry.status !== 'RUNNING' ||
      typeof entry.content !== 'string'
    )
      continue;
    const taskId = entry.content.match(/task id:\s*([^\s"'`]+)/i)?.[1];
    const description = entry.content.match(/(?:^|\n)Task Description: ([\s\S]*?)\nTask logs are available at:/)?.[1];
    if (!ownsTaskId(taskId, sessionId)) continue;
    receipts.push(
      ...commands
        .filter((command) => entry.step_index === command.stepIndex && description === command.executedCommand)
        .map(({ stepIndex }) => ({ stepIndex, taskId })),
    );
  }
  return receipts;
}

/** Approved commands plus native launch evidence never prove a command's final result. */
export function withAgyBackgroundReceipts(observed: AgyNativeObservedTurn, profileHome: string): AgyNativeObservedTurn {
  const pending = observed.turn.toolCalls.filter(
    (call) =>
      call.toolName === 'run_command' &&
      call.state === 'ACTIVE' &&
      !call.completedOnce &&
      call.errorMessage === null &&
      typeof call.parameters.CommandLine === 'string',
  );
  if (
    !pending.length ||
    observed.turn.anomalies.length ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(observed.sessionId)
  )
    return observed;
  const path = join(profileHome, '.gemini', 'config', '.cat-cafe-command-ledger.sqlite');
  let db: ReceiptDatabase | undefined;
  try {
    if (!physicalReceiptFile(path)) return observed;
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (path: string, options: { readOnly: boolean }) => ReceiptDatabase;
    };
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare('SELECT command_json, task_id FROM approved_commands ORDER BY id DESC LIMIT 256').all();
    const commands = rows.flatMap((row) => {
      const command = matchingCommand(row, pending, observed.sessionId);
      return command ? [command] : [];
    });
    const matches = new Map<number, Set<string>>();
    // A hydrated task_id is only the hook's last binding. Verify its original
    // native evidence too, so hydration cannot erase conflicting task IDs.
    for (const receipt of transcriptReceipts(profileHome, observed.sessionId, commands)) {
      const tasks = matches.get(receipt.stepIndex) ?? new Set<string>();
      tasks.add(receipt.taskId);
      matches.set(receipt.stepIndex, tasks);
    }
    for (const { stepIndex, taskId } of commands) {
      if (taskId) matches.get(stepIndex)?.add(taskId);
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
