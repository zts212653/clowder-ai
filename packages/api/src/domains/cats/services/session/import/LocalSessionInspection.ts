import { execFile } from 'node:child_process';
import type { Dir } from 'node:fs';
import { opendir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { humanSessionFirstLine } from '@cat-cafe/shared';
import type { LocalSessionMetadata } from '../../types.js';
import { claudeLocalConfigRoot, claudeSessionTranscriptPath } from './claude-transcript-path.js';

const execFileAsync = promisify(execFile);
const WINDOWS_SHARING_VIOLATION = 32;
export const claudeInspectedTranscript = Symbol('claudeInspectedTranscript');
export type ClaudeInspectedLocalSession = LocalSessionMetadata & {
  readonly [claudeInspectedTranscript]: { root: string; cwd: string };
};
const windowsWriterProbe = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $handle = [IO.File]::Open($env:CLOWDER_CLAUDE_WRITER_TRANSCRIPT, [IO.FileMode]::Open, [IO.FileAccess]::Read,',
  '    [IO.FileShare]::Read -bor [IO.FileShare]::Delete)',
  '  $handle.Dispose()',
  '} catch {',
  '  $cause = $_.Exception.GetBaseException()',
  `  if ($cause -is [IO.IOException] -and ($cause.HResult -band 0xffff) -eq ${WINDOWS_SHARING_VIOLATION}) {`,
  `    exit ${WINDOWS_SHARING_VIOLATION}`,
  '  }',
  '  throw',
  '}',
].join('\n');

/** Probe writable descriptors for this exact history file; never scan transcript contents. */
export async function hasClaudeSessionWriter(path: string): Promise<boolean> {
  const windows = process.platform === 'win32';
  try {
    if (windows) {
      // A read handle that does not share writes conflicts with a live writer.
      const powershell = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsWriterProbe], {
        env: { ...process.env, CLOWDER_CLAUDE_WRITER_TRANSCRIPT: path },
        timeout: 3000,
        maxBuffer: 65536,
        windowsHide: true,
      });
      return false;
    }
    const { stdout } = await execFileAsync('lsof', ['-F', 'fa', '--', path], { timeout: 1500, maxBuffer: 65536 });
    return /^a[wu]$/m.test(stdout);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      if (windows && error.code === WINDOWS_SHARING_VIOLATION) return true;
      if (!windows && error.code === 1) return false;
    }
    throw new Error('Unable to verify the Claude Code session writer');
  }
}

/** Claude Code owns a small live-process registry, separate from conversation history. */
export async function hasClaudeRegisteredSessionWriter(root: string, sessionId: string): Promise<boolean> {
  let directory: Dir;
  try {
    directory = await opendir(join(root, 'sessions'));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
  let checked = 0;
  for await (const file of directory) {
    if (!file.isFile() || !/^\d+\.json$/.test(file.name)) continue;
    if (++checked > 128) throw new Error('Unable to verify all Claude Code session writers');
    const path = join(root, 'sessions', file.name);
    try {
      if ((await stat(path)).size > 16384) throw new Error('Claude process metadata exceeds its read budget');
      const entry = JSON.parse(await readFile(path, 'utf8')) as { sessionId?: unknown; pid?: unknown };
      if (entry.sessionId !== sessionId || !Number.isSafeInteger(entry.pid) || Number(entry.pid) <= 0) continue;
      try {
        process.kill(Number(entry.pid), 0);
        return true;
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') continue;
        throw error;
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
  }
  return false;
}

export async function inspectClaudeLocalSession(sessionId: string): Promise<ClaudeInspectedLocalSession> {
  const root = claudeLocalConfigRoot();
  const { getSessionInfo } = await import('@anthropic-ai/claude-agent-sdk');
  const info = await getSessionInfo(sessionId);
  if (!info?.cwd || !isAbsolute(info.cwd)) throw new Error('The original Claude Code session metadata is unavailable');
  const path = claudeSessionTranscriptPath(root, info.cwd, sessionId);
  if ((await hasClaudeRegisteredSessionWriter(root, sessionId)) || (await hasClaudeSessionWriter(path))) {
    throw Object.assign(new Error('This session is running in Claude Code'), { code: 'SESSION_ACTIVE_WRITER' });
  }
  return {
    [claudeInspectedTranscript]: { root, cwd: info.cwd },
    sessionId: info.sessionId,
    clientId: 'anthropic',
    firstPrompt: humanSessionFirstLine(info.firstPrompt ?? ''),
    projectPath: info.cwd,
    lastActivityAt: info.lastModified,
    turnCount: null,
  };
}
