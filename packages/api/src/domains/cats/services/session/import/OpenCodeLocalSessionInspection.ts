import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { hasOpenCodeV2Sessions, readOpenCodeLocalSessions } from './OpenCodeLocalSessionIndex.js';

const execFileAsync = promisify(execFile);
const PROCESS_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const UNFINISHED_TURN_RECENCY_MS = 10 * 60_000;
const windowsProcessSnapshot = z.array(z.strictObject({ CommandLine: z.string().trim().min(1) }));
const windowsProcessQuery = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  `$rows = @(Get-CimInstance Win32_Process -Filter "Name = 'opencode.exe'" -ErrorAction Stop | Select-Object CommandLine)`,
  'ConvertTo-Json -InputObject $rows -Compress',
].join('; ');

function hasSessionArgument(args: readonly string[], sessionId: string): boolean {
  return args.some(
    (arg, index) =>
      ((arg === '--session' || arg === '-s') && args[index + 1] === sessionId) || arg === `--session=${sessionId}`,
  );
}

// Windows only treats backslashes specially when followed by a double quote.
function splitWindowsCommandLine(commandLine: string) {
  const args: string[] = [];
  const separator = /[ \t]/;
  let index = 0;
  while (index < commandLine.length) {
    if (separator.test(commandLine[index])) {
      index++;
      continue;
    }
    let arg = '';
    let quoted = false;
    while (index < commandLine.length && (quoted || !separator.test(commandLine[index]))) {
      const start = index;
      while (commandLine[index] === '\\') index++;
      if (commandLine[index] !== '"') {
        if (index > start) arg += commandLine.slice(start, index);
        else arg += commandLine[index++];
        continue;
      }
      const backslashes = index - start;
      arg += '\\'.repeat(Math.floor(backslashes / 2));
      if (backslashes % 2 !== 0) arg += '"';
      else if (quoted && commandLine[index + 1] === '"') {
        arg += '"';
        index++;
      } else quoted = !quoted;
      index++;
    }
    args.push(arg);
  }
  return args;
}

export function hasOpenCodeSessionProcess(output: string, sessionId: string): boolean {
  return output.split('\n').some((line) => {
    const words = line.trim().split(/\s+/);
    if (!words.some((word) => /(?:^|\/)opencode$/.test(word))) return false;
    return hasSessionArgument(words, sessionId);
  });
}

export async function assertOpenCodeSessionProcessInactive(sessionId: string): Promise<void> {
  const windows = process.platform === 'win32';
  const { stdout } = windows
    ? await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsProcessQuery], {
        timeout: 3_000,
        maxBuffer: PROCESS_SNAPSHOT_MAX_BYTES,
        windowsHide: true,
      })
    : await execFileAsync('ps', ['-axo', 'command='], { timeout: 1500, maxBuffer: PROCESS_SNAPSHOT_MAX_BYTES });
  const active = windows
    ? windowsProcessSnapshot.parse(JSON.parse(stdout)).some(({ CommandLine }) => {
        const args = splitWindowsCommandLine(CommandLine);
        const end = args.indexOf('--', 1);
        return hasSessionArgument(args.slice(1, end < 0 ? undefined : end), sessionId);
      })
    : hasOpenCodeSessionProcess(stdout, sessionId);
  if (active) throw Object.assign(new Error('This session is running in OpenCode'), { code: 'SESSION_ACTIVE_WRITER' });
}

export async function inspectOpenCodeLocalSession(path: string, sessionId: string, expectedProjectPath?: string) {
  const session = readOpenCodeLocalSessions(path, { sessionId }).sessions[0];
  if (expectedProjectPath && relative(expectedProjectPath, await realpath(session.projectPath)))
    throw new Error('OpenCode session belongs to a different workspace');
  await assertOpenCodeSessionProcessInactive(sessionId);
  // A Desktop/server writer has no --session argv. V2 tracks busy/idle at the session level.
  // The legacy format uses unfinished assistant metadata. Both markers can outlive a crashed process.
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    const row = db
      .prepare(
        hasOpenCodeV2Sessions(db)
          ? 'SELECT max(time_updated, time_busy) AS updatedAt, NULL AS completed FROM session_v2 WHERE id = ? AND time_busy IS NOT NULL AND (time_idle IS NULL OR time_idle < time_busy)'
          : "SELECT time_updated AS updatedAt, json_extract(data, '$.time.completed') AS completed FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created DESC LIMIT 1",
      )
      .get(sessionId) as { updatedAt: number; completed: number | null } | undefined;
    if (
      row?.completed === null &&
      Math.max(row.updatedAt, session.lastActivityAt) >= Date.now() - UNFINISHED_TURN_RECENCY_MS
    )
      throw Object.assign(new Error('This OpenCode session has a recently active unfinished turn'), {
        code: 'SESSION_ACTIVE_WRITER',
      });
  } finally {
    db.close();
  }
  return session;
}
