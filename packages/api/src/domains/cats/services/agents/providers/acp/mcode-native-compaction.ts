import type { AgentService, ProviderCompactionObservation } from '../../../types.js';
import type { AcpClient } from './AcpClient.js';

/**
 * Upstream's shared compaction observation carries no usage fields. The
 * MiniMax Code provider measures the compacted window on the wire, so it
 * publishes the measurement as a local extension of the shared observation;
 * the shared contract grows the fields with the route that records them.
 */
export interface McodeCompactionObservation extends ProviderCompactionObservation {
  readonly contextUsage?: { readonly usedTokens: number; readonly windowTokens: number };
  /** The native compact succeeded, but no reliable usage metadata was reported. */
  readonly contextUsageStatus?: 'unavailable';
}

export interface NativeCompactionNotNeeded {
  readonly outcome: 'not_needed';
}

const MCODE_LAUNCHER = /^mcode(?:\.(?:cmd|exe|ps1|js|cjs|mjs))?$/;
const SCRIPT_RUNNER = /^node(?:\.exe)?$/;
const MCODE_CLI = /^cli\.(?:js|mjs|cjs)$/;
const MCODE_PACKAGE = /(?:^|\/)@minimax-ai\/code\//;
// Node options whose separate value is itself a module path: that value is never the executed script.
const NODE_PATH_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader']);

/** Lower-cased path with `/` separators, so a Windows launcher matches the same way as a POSIX one. */
function normalizedPath(token: string): string {
  return token.trim().replaceAll('\\', '/').toLowerCase();
}
function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** What a launch executes: the command itself, or for `node [options] <script> [args]` that script and its args. */
function executedScript(
  command: string,
  args: readonly unknown[],
): { script: string; args: readonly unknown[] } | undefined {
  const entry = normalizedPath(command);
  if (!SCRIPT_RUNNER.test(baseName(entry))) return { script: entry, args };
  let expectsValue = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (typeof token !== 'string' || !token.trim()) continue;
    if (expectsValue) {
      expectsValue = false;
      continue;
    }
    if (NODE_PATH_OPTIONS.has(token)) {
      expectsValue = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    return { script: normalizedPath(token), args: args.slice(index + 1) };
  }
  return undefined;
}

/**
 * Official mcode entry, including the Node pin needed by its native SQLite dependency: what the
 * launch executes is the `mcode` launcher (0.8.8 `bin.mcode`, including the Windows shims) or the
 * packaged `@minimax-ai/code` cli.js, run directly or as the script of a Node runner, and the `acp`
 * subcommand follows that entry. Arguments never stand in for the entry: `--workspace /tmp/mcode`
 * on another client, or another script that merely passes the mcode cli as an option value, stay
 * what they are.
 */
export function isMcodeAcpLaunch(
  acpConfig?: {
    readonly command?: string | null;
    readonly startupArgs?: readonly string[] | null;
  } | null,
): boolean {
  const command = acpConfig?.command?.trim();
  if (!command) return false;
  const executed = executedScript(command, acpConfig?.startupArgs ?? []);
  if (!executed) return false;
  const file = baseName(executed.script);
  const isMcode = MCODE_LAUNCHER.test(file) || (MCODE_CLI.test(file) && MCODE_PACKAGE.test(executed.script));
  return isMcode && executed.args.includes('acp');
}

/**
 * One native compact under Host session custody. The lease pool refuses a
 * second owner of a session that still has an active lease, so a turn and a
 * compact cannot both write to it. The compact passes the owning member's
 * currentness check like a turn does: a stale member is refused before it
 * reaches the wire, again once the lease is owned, and before a carrier spawns.
 */
export function createMcodeNativeCompaction(input: {
  pool: {
    acquire(
      requestedId: string | undefined,
      signal: AbortSignal,
      currentness?: { readonly assertCurrent?: () => void },
    ): Promise<{
      client: Pick<AcpClient, 'loadSession' | 'promptStream' | 'cancelSession'>;
      resumeAvailable: boolean;
      remember(nativeId: string): void;
      release(): Promise<boolean>;
    }>;
  };
  lifetime: AbortSignal;
  projectRoot: string;
  assertCurrent: () => void;
}): NonNullable<AgentService['requestNativeCompaction']> {
  const { pool, lifetime, projectRoot, assertCurrent } = input;
  return async (request) => {
    assertCurrent();
    const lease = await pool.acquire(
      request.sessionId,
      AbortSignal.any([lifetime, AbortSignal.timeout(request.timeoutMs)]),
      { assertCurrent },
    );
    try {
      // The lease may have waited for a predecessor or a cold start; the member can change meanwhile.
      assertCurrent();
    } catch (error) {
      // Custody returns to the pool even when the carrier cannot be closed.
      await lease.release().catch(() => undefined);
      throw error;
    }
    if (!lease.resumeAvailable) {
      await lease.release();
      throw new Error('mcode_native_session_owner_unavailable');
    }
    // Bind the exact session to this carrier so the next turn resumes where the compact ran.
    lease.remember(request.sessionId);
    // Upstream's shared request carries no native working directory yet, so the
    // provider reads it only when the caller supplies one and falls back to the
    // member's project root otherwise.
    const requestedDirectory =
      'workingDirectory' in request && typeof request.workingDirectory === 'string'
        ? request.workingDirectory
        : undefined;
    // Custody passes to the wire request: a timeout rejects here first, and only
    // the real operation settling may release the session.
    const result = await requestMcodeCompaction({
      ...request,
      workingDirectory: requestedDirectory ?? projectRoot,
      client: lease.client,
      onSettled: () => lease.release(),
    });
    // Upstream's shared contract has no room for the "not needed" outcome yet.
    // The provider never fabricates a compaction event for it; the route that
    // reports that outcome lands with the follow-up PR.
    return result as ProviderCompactionObservation;
  };
}

/** Qualified against MiniMax Code 0.8.8's built-in ACP /compact response. */
export async function requestMcodeCompaction(input: {
  client: Pick<AcpClient, 'loadSession' | 'promptStream' | 'cancelSession'>;
  sessionId: string;
  workingDirectory: string;
  invocationId: string;
  timeoutMs: number;
  onObserved?: (event: ProviderCompactionObservation) => Promise<void>;
  /** Releases session custody only when the actual operation (including a late load) settles. */
  onSettled?: () => void;
}): Promise<McodeCompactionObservation | NativeCompactionNotNeeded> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = async () => {
    const loaded = await input.client.loadSession(input.sessionId, input.workingDirectory, []);
    if (expired) throw new Error('mcode_native_compaction_timeout');
    if (loaded.sessionId !== input.sessionId) throw new Error('mcode_native_session_mismatch');
    const { events, text, stopReason } = await collectCompaction(input.client, input.sessionId, input.timeoutMs);
    if (expired) throw new Error('mcode_native_compaction_timeout');
    if (stopReason !== 'end_turn') throw new Error('mcode_native_compaction_incomplete');
    if (text === 'No compaction is needed for this conversation yet.') return { outcome: 'not_needed' as const };
    if (!text.startsWith('Compaction completed.\n')) throw new Error('mcode_native_compaction_unverified');
    const counts = [...text.matchAll(/^(?:Messages|Tokens): ([\d,]+) → ([\d,]+)$/gm)].map((match) => [
      Number(match[1].replaceAll(',', '')),
      Number(match[2].replaceAll(',', '')),
    ]);
    if (
      !counts.length ||
      counts.some(([before, after]) => !Number.isSafeInteger(before) || !Number.isSafeInteger(after))
    )
      throw new Error('mcode_native_compaction_unverified');
    // Rebuilding native instructions can increase the token count. Only the
    // provider's explicit no-op result means nothing happened, not a heuristic.
    const usage = events
      .filter((event) => event.sessionId === input.sessionId && event.update.sessionUpdate === 'usage_update')
      .at(-1)?.update;
    const used = usage?.used;
    const size = usage?.size;
    const contextUsage =
      typeof used === 'number' &&
      Number.isFinite(used) &&
      used >= 0 &&
      typeof size === 'number' &&
      Number.isFinite(size) &&
      size > 0
        ? { usedTokens: used, windowTokens: size }
        : undefined;
    const event: ProviderCompactionObservation = {
      eventId: `context-compaction:mcode:${input.sessionId}:${input.invocationId}`,
      runtimeSessionId: input.sessionId,
      evidenceRef: `mcode_acp_compact:${input.sessionId}:${input.invocationId}`,
    };
    await input.onObserved?.(event);
    // Even read-only /context uses the prompt/cancel lifecycle. A timeout would
    // seal this completed session. Optional usage must never start another turn.
    const observation: McodeCompactionObservation = contextUsage
      ? { ...event, contextUsage }
      : { ...event, contextUsageStatus: 'unavailable' };
    return observation;
  };
  let expired = false;
  try {
    return await Promise.race([
      operation().finally(input.onSettled),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          input.client.cancelSession(input.sessionId);
          reject(new Error('mcode_native_compaction_timeout'));
        }, input.timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function collectCompaction(client: Pick<AcpClient, 'promptStream'>, sessionId: string, timeoutMs: number) {
  const events = [];
  const stream = client.promptStream(sessionId, '/compact', { timeoutMs });
  let next = await stream.next();
  while (!next.done) {
    events.push(next.value);
    next = await stream.next();
  }
  const text = events
    .flatMap((event) => {
      if (event.sessionId !== sessionId || event.update.sessionUpdate !== 'agent_message_chunk') return [];
      const content = event.update.content;
      return content && !Array.isArray(content) && content.type === 'text' ? [content.text] : [];
    })
    .join('')
    .trim();
  return { events, text, stopReason: next.value };
}
