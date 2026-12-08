import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  locateRolloutFile,
  parseRolloutRecordLine,
  parseTailLines,
  toCandidateSnapshot,
} from '../../../../cats/services/agents/providers/codex-session-context-snapshot.js';

const maxRolloutBytes = 256 * 1024;

async function inspectRollout(sessionsRoot: string, sessionId: string) {
  const path = await locateRolloutFile(sessionId, sessionsRoot, true);
  if (!path || (await realpath(path)) !== path) return;
  const metadata = await stat(path);
  if (!metadata.isFile()) return;
  return { path, metadata };
}

/** Observe only the selected native process's single, completed CLI turn. */
export async function captureCodexCliContext(sessionsRoot: string, resumedId: string | undefined, prompt: string) {
  if (!isAbsolute(sessionsRoot)) return;
  const initial = resumedId ? await inspectRollout(sessionsRoot, resumedId).catch(() => undefined) : undefined;
  if (resumedId && !initial) return;
  const startedAt = Date.now();
  return async (sessionId: string, completedAt: number, nativeTurnId?: string) => {
    if (resumedId && resumedId !== sessionId) return;
    const current = await inspectRollout(sessionsRoot, sessionId);
    if (!current) return;
    if (
      initial &&
      (initial.path !== current.path ||
        initial.metadata.dev !== current.metadata.dev ||
        initial.metadata.ino !== current.metadata.ino)
    )
      return;
    if (!initial && current.metadata.birthtimeMs < startedAt) return;
    const start = initial?.metadata.size ?? 0;
    const length = current.metadata.size - start;
    if (length <= 0 || length > maxRolloutBytes) return;
    const handle = await open(current.path, 'r');
    try {
      const metadata = await handle.stat();
      if (
        metadata.dev !== current.metadata.dev ||
        metadata.ino !== current.metadata.ino ||
        metadata.size !== current.metadata.size ||
        metadata.mtimeMs !== current.metadata.mtimeMs
      )
        return;
      const headerBuffer = Buffer.alloc(Math.min(metadata.size, maxRolloutBytes));
      const header = await handle.read(headerBuffer, 0, headerBuffer.length, 0);
      const firstNewline = headerBuffer.subarray(0, header.bytesRead).indexOf(10);
      if (firstNewline < 0) return;
      const session = parseRolloutRecordLine(headerBuffer.toString('utf8', 0, firstNewline), 0, firstNewline + 1);
      if (session?.rowType !== 'session_meta' || session.payload.id !== sessionId) return;
      const buffer = Buffer.alloc(length);
      const tail = await handle.read(buffer, 0, length, start);
      if (tail.bytesRead !== length || buffer[length - 1] !== 10) return;
      const end = await handle.stat();
      if (end.size !== metadata.size || end.mtimeMs !== metadata.mtimeMs) return;

      let turnId: string | undefined;
      let closed = false;
      let acceptedPrompt = false;
      let usage: { contextWindowSize: number; contextUsedTokens: number } | undefined;
      for (const row of parseTailLines({ buffer, startByteOffset: start })) {
        const time = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
        if (!(time >= startedAt && time <= completedAt)) continue;
        const id = typeof row.payload.turn_id === 'string' ? row.payload.turn_id : undefined;
        if (row.rowType === 'turn_context' || (row.rowType === 'event_msg' && row.payload.type === 'task_started')) {
          if (!id || closed || (turnId && turnId !== id) || (nativeTurnId && nativeTurnId !== id)) return;
          turnId = id;
        }
        if (row.rowType !== 'event_msg') continue;
        if (row.payload.type === 'turn_aborted' || row.payload.type === 'task_aborted') return;
        if (row.payload.type === 'user_message') {
          if (closed || acceptedPrompt || row.payload.message !== prompt) return;
          acceptedPrompt = true;
        }
        if (row.payload.type === 'task_complete') {
          if (!turnId || closed || (id && id !== turnId)) return;
          closed = true;
        }
        if (row.payload.type !== 'token_count') continue;
        if (!turnId || closed || (id && id !== turnId)) return;
        const snapshot = toCandidateSnapshot(row.payload, row.timestamp)?.snapshot;
        if (
          snapshot &&
          Number.isSafeInteger(snapshot.contextWindowTokens) &&
          snapshot.contextWindowTokens > 0 &&
          Number.isSafeInteger(snapshot.contextUsedTokens) &&
          snapshot.contextUsedTokens >= 0
        ) {
          usage = { contextWindowSize: snapshot.contextWindowTokens, contextUsedTokens: snapshot.contextUsedTokens };
        }
      }
      if (closed && (nativeTurnId || acceptedPrompt)) return usage;
    } finally {
      await handle.close();
    }
  };
}
