import { realpathSync, statSync } from 'node:fs';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { isCliError, isCliPlainTextResult, isCliTimeout, spawnCli } from '../../../../../utils/cli-spawn.js';

const log = createModuleLogger('opencode-agent');

export const OPENCODE_AUTO_APPROVE_FLAG = '--auto';
export const OPENCODE_STANDALONE_FLAG = '--standalone';
/**
 * OpenCode only emits `reasoning` parts in `run --format json` when this flag
 * is present. Without it the provider's `reasoning_content` still arrives and
 * is counted in `tokens.reasoning`, but it never reaches the event stream.
 */
export const OPENCODE_THINKING_FLAG = '--thinking';
const OPENCODE_DEFAULT_AUTO_APPROVE_FLAGS = [
  OPENCODE_AUTO_APPROVE_FLAG,
  '--dangerously-skip-permissions',
  '--yolo',
] as const;
const OPENCODE_AUTO_APPROVE_FLAG_ALIASES = new Set([
  ...OPENCODE_DEFAULT_AUTO_APPROVE_FLAGS,
  '--no-auto',
  '--no-yolo',
  '--no-dangerously-skip-permissions',
]);
const OPENCODE_AUTO_APPROVE_PROBE_TIMEOUT_MS = 10_000;
const OPENCODE_AUTO_APPROVE_UNAVAILABLE_MESSAGE =
  'OpenCode run --help did not advertise a supported auto-approval flag; continuing without default approval flag injection.';
const OPENCODE_AUTO_APPROVE_PROBE_FAILED_MESSAGE =
  'Unable to confirm OpenCode auto-approval flag support; continuing without default approval flag injection.';

export type OpenCodeAutoApproveProbeResult = {
  approvalFlag?: string;
  standalone?: boolean;
  /**
   * Whether this CLI advertises `--pure`. OpenCode v2.0.28 does not, and passing it
   * makes the CLI print help and exit before sending a request, so callers must not
   * inject it unless this is true. The no-tool guarantee itself comes from the
   * config channels (`OPENCODE_CONFIG_CONTENT` / `OPENCODE_PERMISSION`), not the flag.
   */
  pure?: boolean;
  thinking?: boolean;
  warning?: string;
  cacheable?: boolean;
};
export type OpenCodeAutoApproveProbeFn = (options: {
  command: string;
  cwd?: string;
  env?: Record<string, string | null>;
}) => Promise<OpenCodeAutoApproveProbeResult>;
type OpenCodeHelpProbeResult = { status: 'ok'; helpText: string } | { status: 'transient-failure' };

export function getCliFlagName(part: string): string | null {
  if (!part.startsWith('-')) return null;
  const equalsIndex = part.indexOf('=');
  return equalsIndex > 0 ? part.slice(0, equalsIndex) : part;
}

export function parseOpenCodeCliConfigArgs(cliConfigArgs?: readonly string[]): string[] {
  const userParts: string[] = [];
  for (const arg of cliConfigArgs ?? []) {
    userParts.push(...arg.trim().split(/\s+/));
  }
  return userParts;
}

export function userControlsOpenCodeAutoApprove(userFlags: ReadonlySet<string>): boolean {
  return Array.from(OPENCODE_AUTO_APPROVE_FLAG_ALIASES).some((flag) => userFlags.has(flag));
}

function hasStandaloneBooleanValue(flag: string, value = ''): boolean {
  return flag === OPENCODE_STANDALONE_FLAG && /^(?:true|false|0|1)$/.test(value);
}

/** Transport alone may cross the read-only/finalizer argument boundary. */
export function getOpenCodeTransportArgs(cliConfigArgs?: readonly string[]): string[] {
  return getOpenCodeTransportArgv(parseOpenCodeCliConfigArgs(cliConfigArgs));
}

export function getOpenCodeTransportArgv(userParts: readonly string[]): string[] {
  const transport: string[] = [];
  for (let i = 0; i < userParts.length && userParts[i] !== '--'; i++) {
    const name = getCliFlagName(userParts[i]);
    if ([OPENCODE_STANDALONE_FLAG, '--no-standalone'].includes(name ?? '')) {
      transport.push(userParts[i]);
      if (hasStandaloneBooleanValue(userParts[i], userParts[i + 1])) {
        transport.push(userParts[++i]);
      }
    } else if (name === '--server') {
      transport.push(userParts[i]);
      if (userParts[i] === '--server' && userParts[i + 1] && !userParts[i + 1].startsWith('-')) {
        transport.push(userParts[++i]);
      }
    }
  }
  return transport;
}

export function usesSharedOpenCodeServer(transport: readonly string[]): boolean {
  return transport.some((part, index) => {
    const name = getCliFlagName(part);
    if (name === '--server' || name === '--no-standalone') return true;
    if (name !== OPENCODE_STANDALONE_FLAG) return false;
    if (part !== OPENCODE_STANDALONE_FLAG) return part !== '--standalone=true';
    return /^(?:false|0)$/.test(transport[index + 1] ?? '');
  });
}

async function probeOpenCodeHelp(
  command: string,
  args: readonly string[],
  cwd?: string,
  env?: Record<string, string | null>,
): Promise<OpenCodeHelpProbeResult> {
  let helpText = '';
  try {
    for await (const event of spawnCli({
      command,
      args,
      outputMode: 'plainText',
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      // Capability discovery is not an invocation. It must not write an owner
      // manifest or retain the first caller's execution coordinates in the
      // module-level cached probe.
      bindExecutionOwner: false,
      timeoutMs: OPENCODE_AUTO_APPROVE_PROBE_TIMEOUT_MS,
    })) {
      if (isCliPlainTextResult(event)) {
        helpText = `${event.stdout}\n${event.stderr}`;
        continue;
      }
      if (isCliTimeout(event)) {
        log.warn({ command, timeoutMs: OPENCODE_AUTO_APPROVE_PROBE_TIMEOUT_MS }, 'OpenCode help probe timed out');
        return { status: 'transient-failure' };
      }
      if (isCliError(event)) {
        log.warn({ command, exitCode: event.exitCode, signal: event.signal }, 'OpenCode help probe failed');
        return { status: 'transient-failure' };
      }
    }
  } catch (err) {
    log.warn({ command, err }, 'OpenCode help probe threw');
    return { status: 'transient-failure' };
  }

  return { status: 'ok', helpText };
}

export async function probeOpenCodeAutoApproveSupport(
  command: string,
  cwd?: string,
  env?: Record<string, string | null>,
): Promise<OpenCodeAutoApproveProbeResult> {
  const visibleHelp = await probeOpenCodeHelp(command, ['run', '--help'], cwd, env);
  if (visibleHelp.status !== 'ok') {
    return { warning: OPENCODE_AUTO_APPROVE_PROBE_FAILED_MESSAGE, cacheable: false };
  }

  const standalone = /(?:^|\s)--standalone(?=\s|[=,]|$)/m.test(visibleHelp.helpText);
  const pure = /(?:^|\s)--pure(?=\s|[=,]|$)/m.test(visibleHelp.helpText);
  const thinking = /(?:^|\s)--thinking(?=\s|[=,]|$)/m.test(visibleHelp.helpText);

  for (const flag of OPENCODE_DEFAULT_AUTO_APPROVE_FLAGS) {
    if (visibleHelp.helpText.includes(flag)) return { approvalFlag: flag, standalone, pure, thinking };
  }

  // Do not probe unadvertised aliases with `run <flag> --help`. Some yargs
  // versions process `--help` before validating unknown flags, so that command
  // exits 0 even when the candidate would make a real invocation exit 1.
  return { warning: OPENCODE_AUTO_APPROVE_UNAVAILABLE_MESSAGE, cacheable: true, standalone, pure, thinking };
}

function isOpenCodeAutoApproveProbeCacheable(result: OpenCodeAutoApproveProbeResult): boolean {
  if (result.cacheable !== undefined) return result.cacheable;
  if (result.warning && !result.approvalFlag) return result.warning === OPENCODE_AUTO_APPROVE_UNAVAILABLE_MESSAGE;
  return true;
}

export function cacheOpenCodeAutoApproveProbe(
  probe: Promise<OpenCodeAutoApproveProbeResult>,
  clearCache: (promise: Promise<OpenCodeAutoApproveProbeResult>) => void,
): Promise<OpenCodeAutoApproveProbeResult> {
  const cachedProbe = probe.then(
    (result) => {
      if (!isOpenCodeAutoApproveProbeCacheable(result)) clearCache(cachedProbe);
      return result;
    },
    (err) => {
      clearCache(cachedProbe);
      throw err;
    },
  );
  return cachedProbe;
}

/**
 * Identity of the binary a capability conclusion belongs to.
 *
 * The caller passes whatever `resolveCliCommand` returned, but that string is not a
 * stable identity: OpenCode can be replaced on PATH (the old path disappears and the
 * next candidate wins) or upgraded in place (same path, different advertised flags).
 * Keying on the path alone therefore keeps a stale conclusion and hands `--thinking`
 * to a binary that never advertised it. The key includes the resolved real path and
 * the file identity so an in-place upgrade invalidates the entry too.
 *
 * Synchronous on purpose: the answer decides which flags go into the child's argv, so
 * it must be settled before the CLI is spawned. Two syscalls against a path the caller
 * already resolved are cheaper than a new await boundary on every invocation.
 */
export function resolveOpenCodeProbeCacheKey(command: string): string {
  try {
    const realPath = realpathSync(command);
    const stats = statSync(realPath);
    return `${realPath}|${stats.size}|${Math.floor(stats.mtimeMs)}`;
  } catch {
    // Not resolvable (fixture paths, PATH candidate already gone): fall back to the
    // command string so each distinct request still gets its own entry.
    return command;
  }
}

const OPENCODE_PROBE_CACHE_LIMIT = 8;
const sharedOpenCodeProbeCache = new Map<string, Promise<OpenCodeAutoApproveProbeResult>>();

/**
 * One probe per binary identity, shared by every caller in the process.
 * Rejected probes evict their own entry so a transient failure is retried instead of
 * becoming a permanent conclusion.
 */
export function getCachedOpenCodeProbe(
  key: string,
  probe: () => Promise<OpenCodeAutoApproveProbeResult>,
  cache: Map<string, Promise<OpenCodeAutoApproveProbeResult>> = sharedOpenCodeProbeCache,
): Promise<OpenCodeAutoApproveProbeResult> {
  const cached = cache.get(key);
  if (cached) return cached;
  const promise = cacheOpenCodeAutoApproveProbe(probe(), (settled) => {
    if (cache.get(key) === settled) cache.delete(key);
  });
  if (cache.size >= OPENCODE_PROBE_CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, promise);
  return promise;
}
