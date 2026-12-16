/**
 * F171: Detect which agent CLI clients are installed on the user's machine.
 * Only returns clients that are actually available for binding.
 *
 * LL-055 (src extension): never spawn agent runtimes for detection. Use
 * existence probes (`which`/`where`) only. Reason: complex CLIs like
 * `opencode` boot a full agent process for `opencode version`, ignore
 * SIGTERM on `exec` timeout, and macOS lacks PR_SET_PDEATHSIG so the
 * orphaned child burns CPU forever (PPID=1, ~67% CPU per leak observed
 * 2026-05-08). PATH probes can't spawn anything we have to babysit.
 *
 * A PATH hit is not enough: leftover config directories and zero-byte npm
 * forwarding shims can survive an uninstall. Detection therefore resolves the
 * concrete binary/shim path and only counts a real, readable, non-zero-byte
 * regular file as runnable. Local config residue without a runnable binary is
 * reported as `stale` and excluded from the available list.
 */

import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { promisify } from 'node:util';
import {
  invalidateCliCommand,
  resolveCliCommand,
  resolveCliPathEntry,
  selectWindowsPathEntry,
} from '../../../../utils/cli-resolve.js';

import { type ClientAuthDeps, detectClientAuth } from './client-auth.js';

const execFileAsync = promisify(execFile);

export interface DetectedClientDiagnostics {
  /** How the binary path was resolved (never executes the candidate). */
  source: 'path-probe' | 'fallback' | 'injected' | 'none';
  /** Candidate path examined by the probe, when one was returned. */
  candidatePath?: string;
  /** Why the candidate was rejected, when it was not runnable. */
  reason?: string;
}

export interface DetectedClient {
  /** Client ID — the CLI tool identity (claude, codex, gemini, opencode, kimi) */
  client: 'claude' | 'codex' | 'gemini' | 'opencode' | 'kimi';
  /** Provider key matching ClientValue in hub-cat-editor (anthropic, openai, etc.) */
  provider: 'anthropic' | 'openai' | 'google' | 'opencode' | 'kimi';
  /** Human-readable label */
  label: string;
  /** CLI binary name */
  cli: string;
  /**
   * Backward-compatible availability flag. Now true only when a runnable
   * binary was resolved (same as `runnable`), so stale/orphaned config never
   * makes an uninstalled harness look installed.
   */
  installed: boolean;
  /** Whether a real existing readable non-zero-byte binary/shim was resolved. */
  runnable: boolean;
  /** Configured (credential/model config or env key) but without a runnable binary. */
  stale: boolean;
  /** Whether an env API key or a substantive local credential/model config exists. */
  configured: boolean;
  /** Resolved binary/shim path when `runnable` is true. */
  binaryPath?: string;
  /** Spawn-free probe evidence (no file contents or credential values). */
  diagnostics: DetectedClientDiagnostics;
  /**
   * Reserved field — historically held the CLI's `--version` output but that probe
   * was removed (see LL-055 src extension). Always undefined now; kept for frontend
   * type compat (ClientStep renders `{c.version && <span>v{version}</span>}` so
   * undefined naturally hides the line).
   */
  version?: string;
  /** Whether an API key env var is set for this provider */
  hasApiKey: boolean;
  /** Whether a usable local CLI credential (or API key) was detected. */
  authenticated: boolean;
  authType: 'environment' | 'native' | 'none';
  accountRef?: string;
}

interface CliSpec {
  client: DetectedClient['client'];
  provider: DetectedClient['provider'];
  label: string;
  cli: string;
  envKey: string;
}

const CLI_SPECS: CliSpec[] = [
  { client: 'claude', provider: 'anthropic', label: 'Claude', cli: 'claude', envKey: 'ANTHROPIC_API_KEY' },
  { client: 'codex', provider: 'openai', label: 'Codex', cli: 'codex', envKey: 'OPENAI_API_KEY' },
  { client: 'opencode', provider: 'opencode', label: 'OpenCode', cli: 'opencode', envKey: 'ANTHROPIC_API_KEY' },
  { client: 'gemini', provider: 'google', label: 'Gemini', cli: 'gemini', envKey: 'GOOGLE_API_KEY' },
  { client: 'kimi', provider: 'kimi', label: 'Kimi', cli: 'kimi', envKey: 'MOONSHOT_API_KEY' },
];

/** Injected filesystem probe seam for `isRunnableBinary` tests. */
export interface BinaryFileProbe {
  stat?: (path: string) => { isFile(): boolean; size: number } | undefined;
  access?: (path: string, mode?: number) => void;
}

/**
 * A runnable binary is a real regular file that is readable and has content.
 * Deliberately does NOT execute or read the binary: LL-055 forbids launching
 * agent runtimes from detection. Removed/zero-byte/unreadable shims fail here.
 */
export function isRunnableBinary(path: string, probe: BinaryFileProbe = {}): boolean {
  try {
    const stat = probe.stat ?? ((file) => statSync(file, { throwIfNoEntry: false }));
    const info = stat(path);
    if (!info || !info.isFile() || info.size <= 0) return false;
    const access = probe.access ?? ((file, mode) => accessSync(file, mode));
    access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export interface BinaryResolution {
  runnable: boolean;
  binaryPath?: string;
  diagnostics: DetectedClientDiagnostics;
}

const PROBE_TIMEOUT_MS = 1000;

interface PathProbeResult {
  path: string | null;
  candidate?: string;
  reason?: string;
}

/**
 * Resolve the binary path using only `where` (Windows) or `command -v`
 * (POSIX). Never launches the target CLI itself. Windows may return several
 * entries (for example a stale zero-byte `.cmd` plus a working `.exe`); entries
 * keep PATH directory precedence from `selectWindowsPathEntry`, and the first
 * usable candidate wins.
 */
function classifyPathProbeLines(lines: readonly string[]): PathProbeResult {
  for (const candidate of lines) {
    if (isRunnableBinary(candidate)) return { path: candidate };
  }
  return {
    path: null,
    ...(lines[0] ? { candidate: lines[0] } : {}),
    reason: 'path_candidate_invalid',
  };
}

async function probeWindowsPath(command: string): Promise<PathProbeResult> {
  try {
    const { stdout } = await execFileAsync('where', [command], {
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      // CreateProcess appends `.exe`; a bare extensionless file on a Windows
      // PATH is an installer artifact, not a launchable command.
      .filter((line) => line.length > 0 && /\.[^\\/]+$/.test(line));
    if (lines.length > 0) {
      const preferred = selectWindowsPathEntry(lines);
      const ordered = preferred ? [preferred, ...lines.filter((line) => line !== preferred)] : lines;
      return classifyPathProbeLines(ordered);
    }
  } catch {
    // Fall through to spawn-free resolution fallbacks.
  }
  return { path: null, reason: 'path_probe_not_found' };
}

async function probePosixPath(command: string): Promise<PathProbeResult> {
  try {
    // `command -v` is a shell builtin on POSIX — execFile can't run it directly.
    // Use `/bin/sh -c "command -v <cli>"` with cli passed as positional arg
    // (sh sets $0/$1 from positional args, no interpolation).
    const { stdout } = await execFileAsync('/bin/sh', ['-c', 'command -v "$1"', '_probe', command], {
      timeout: PROBE_TIMEOUT_MS,
    });
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length > 0) return classifyPathProbeLines(lines);
  } catch {
    // Fall through to spawn-free resolution fallbacks.
  }
  return { path: null, reason: 'path_probe_not_found' };
}

async function probePathBinary(command: string): Promise<PathProbeResult> {
  return process.platform === 'win32' ? probeWindowsPath(command) : probePosixPath(command);
}

/**
 * Fallback for macOS GUI apps / Windows services whose process PATH is stale.
 * Uses the existing filesystem-only resolvers (`resolveCliPathEntry` scans PATH;
 * `resolveCliCommand({ skipPathProbe: true })` checks well-known install roots
 * such as %APPDATA%\\npm) and still validates the resolved file.
 */
function resolveFallbackBinary(command: string): string | null {
  const pathHit = resolveCliPathEntry(command);
  if (pathHit && isRunnableBinary(pathHit)) return pathHit;

  let resolved = resolveCliCommand(command, { skipPathProbe: true });
  if (resolved && !isRunnableBinary(resolved)) {
    // A cached zero-byte shim must not mask a real shim in the fallback roots.
    invalidateCliCommand(command);
    resolved = resolveCliCommand(command, { skipPathProbe: true });
  }
  return resolved && isRunnableBinary(resolved) ? resolved : null;
}

/** Resolve and validate one CLI binary without spawning the agent runtime. */
export async function resolveCliBinary(command: string): Promise<BinaryResolution> {
  const probe = await probePathBinary(command);
  if (probe.path) {
    return {
      runnable: true,
      binaryPath: probe.path,
      diagnostics: { source: 'path-probe', candidatePath: probe.path },
    };
  }
  const fallback = resolveFallbackBinary(command);
  if (fallback) {
    return {
      runnable: true,
      binaryPath: fallback,
      diagnostics: { source: 'fallback', candidatePath: fallback },
    };
  }
  return {
    runnable: false,
    diagnostics: {
      source: 'none',
      ...(probe.candidate ? { candidatePath: probe.candidate } : {}),
      reason: probe.reason ?? 'binary_not_found',
    },
  };
}

/**
 * Spawn-free binary probe. Returns the resolved binary/shim path (preferred).
 * For backward compatibility with existing injected test doubles, a boolean
 * `true` is still accepted as a trusted legacy stub. Production probes always
 * resolve a concrete path and validate it as a readable non-zero-byte file.
 */
export type ExistsOnPath = (cli: string) => Promise<string | boolean | null | undefined>;

function fromInjectedProbe(probed: string | boolean | null | undefined): BinaryResolution {
  if (probed === true) {
    return { runnable: true, diagnostics: { source: 'injected', reason: 'legacy_boolean_true' } };
  }
  if (typeof probed === 'string' && probed.trim().length > 0) {
    if (isRunnableBinary(probed)) {
      return {
        runnable: true,
        binaryPath: probed,
        diagnostics: { source: 'injected', candidatePath: probed },
      };
    }
    return {
      runnable: false,
      diagnostics: { source: 'injected', candidatePath: probed, reason: 'binary_invalid' },
    };
  }
  return { runnable: false, diagnostics: { source: 'injected', reason: 'not_found' } };
}

async function checkCli(
  spec: CliSpec,
  existsOnPath: ExistsOnPath | undefined,
  auth?: ClientAuthDeps,
): Promise<DetectedClient> {
  let resolution: BinaryResolution;
  if (existsOnPath) {
    // A throwing probe must NOT propagate — one bad CLI shouldn't tank the
    // whole detection. Treat any error as "not runnable" (same observable
    // result as a probe that resolved null).
    try {
      resolution = fromInjectedProbe(await existsOnPath(spec.cli));
    } catch {
      resolution = { runnable: false, diagnostics: { source: 'injected', reason: 'probe_error' } };
    }
  } else {
    try {
      resolution = await resolveCliBinary(spec.cli);
    } catch {
      resolution = { runnable: false, diagnostics: { source: 'path-probe', reason: 'probe_error' } };
    }
  }
  const authResult = detectClientAuth(spec.client, spec.envKey, auth);
  const runnable = resolution.runnable;
  return {
    client: spec.client,
    provider: spec.provider,
    label: spec.label,
    cli: spec.cli,
    installed: runnable,
    runnable,
    stale: authResult.configured && !runnable,
    ...(resolution.binaryPath ? { binaryPath: resolution.binaryPath } : {}),
    diagnostics: resolution.diagnostics,
    ...authResult,
  };
}

/**
 * Detect all available CLI clients in parallel.
 * Pass a stub `existsOnPath` from tests to avoid touching the real filesystem.
 */
export async function detectAvailableClients(deps?: {
  existsOnPath?: ExistsOnPath;
  auth?: ClientAuthDeps;
}): Promise<DetectedClient[]> {
  const probe = deps?.existsOnPath;
  const results = await Promise.all(CLI_SPECS.map((spec) => checkCli(spec, probe, deps?.auth)));
  return results;
}

/** Return only clients with a runnable binary (stale/uninstalled clients excluded). */
export async function getInstalledClients(deps?: {
  existsOnPath?: ExistsOnPath;
  auth?: ClientAuthDeps;
}): Promise<DetectedClient[]> {
  const all = await detectAvailableClients(deps);
  return all.filter((c) => c.installed && c.runnable);
}

/** Exposed for tests — assert no spec carries a version-fetching command. */
export function getCliSpecsForTest(): readonly CliSpec[] {
  return CLI_SPECS;
}
