import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveCliCommand } from '../../../../../../../utils/cli-resolve.js';
import { findSystemNode } from '../../../../../../../utils/cli-spawn-win.js';

export interface KimiAcpLaunchCommand {
  readonly command: string;
  readonly args: string[];
}

export interface KimiAcpMcpPolicy {
  readonly mcpSupport: boolean;
}

const PRELOAD_PATH = fileURLToPath(
  new URL('../../../../../../../../runtime/kimi/kimi-acp-mcp-preload.mjs', import.meta.url),
);

/**
 * Exact match for standard npm `cmd-shim` (v4–v7 / npm 7–11) invoking `node`
 * with zero custom env vars and zero extra flags before/after the entry script.
 */
const STANDARD_NPM_CMD_SHIM_MODERN_RE = new RegExp(
  [
    '^@echo off\\n',
    'goto start\\n',
    ':find_dp0\\n',
    'set dp0=%~dp0\\n',
    'exit \\/b\\n',
    ':start\\n',
    'setlocal\\n',
    'call :find_dp0\\n+',
    'if exist "%dp0%\\\\node\\.exe" \\(\\n',
    '\\s*set "_prog=%dp0%\\\\node\\.exe"\\n',
    '\\) else \\(\\n',
    '\\s*set "_prog=node"\\n',
    '\\s*set pathext=%pathext:;\\.js;=;%\\n',
    '\\)\\n+',
    '(?:endlocal & goto #_undefined_# 2>nul \\|\\| title %comspec% & )?"%_prog%"\\s+"%dp0%\\\\([^"\\r\\n]+)"\\s+%\\*$',
  ].join(''),
  'i',
);

/**
 * Exact match for legacy npm `cmd-shim` (npm 6) with identical target in both
 * branches, zero custom env vars, and zero extra flags.
 */
const STANDARD_NPM_CMD_SHIM_LEGACY_RE = new RegExp(
  [
    '^@?if exist "%~dp0\\\\node\\.exe" \\(\\n',
    '\\s*"%~dp0\\\\node\\.exe"\\s+"%~dp0\\\\([^"\\r\\n]+)"\\s+%\\*\\n',
    '\\) else \\(\\n',
    '\\s*@?setlocal\\n',
    '\\s*@?set pathext=%pathext:;\\.js;=;%\\n',
    '\\s*node\\s+"%~dp0\\\\\\1"\\s+%\\*\\n',
    '\\)$',
  ].join(''),
  'i',
);

function parseStandardNpmKimiCmdShim(cmdPath: string): {
  readonly entryPath: string;
  readonly siblingNode: string | null;
} | null {
  if (!existsSync(cmdPath)) return null;
  const normalized = readFileSync(cmdPath, 'utf8').replace(/\r\n/g, '\n').trim();
  const match = STANDARD_NPM_CMD_SHIM_MODERN_RE.exec(normalized) ?? STANDARD_NPM_CMD_SHIM_LEGACY_RE.exec(normalized);
  if (!match) return null;

  const shimDir = dirname(cmdPath);
  const relTarget = match[1].replace(/\\/g, '/');
  const entryPath = resolve(shimDir, relTarget);
  if (!existsSync(entryPath)) return null;

  const siblingNodePath = join(shimDir, 'node.exe');
  return {
    entryPath,
    siblingNode: existsSync(siblingNodePath) ? siblingNodePath : null,
  };
}

function isAffectedKimiVersion(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 7);
}

function isAffectedKimiCodeEntry(entryPath: string): boolean {
  if (!/(?:^|[/\\])dist[/\\]main\.mjs$/.test(entryPath)) return false;
  try {
    const packagePath = join(dirname(dirname(entryPath)), 'package.json');
    const manifest: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
    if (!manifest || typeof manifest !== 'object') return false;
    const record = manifest as Record<string, unknown>;
    return record.name === '@moonshot-ai/kimi-code' && isAffectedKimiVersion(record.version);
  } catch {
    return false;
  }
}

function resolveNodeExecutable(
  resolvedCommand: string,
  target: {
    readonly isNodeBinary: boolean;
    readonly isCmdShim: boolean;
    readonly preferredNode: string | null;
  },
): string | null {
  if (target.isNodeBinary) return resolvedCommand;
  if (target.preferredNode) return target.preferredNode;
  const execIsNode = /^node(?:\.exe)?$/i.test(basename(process.execPath));
  if (target.isCmdShim) {
    return findSystemNode() ?? (execIsNode ? process.execPath : null);
  }
  return execIsNode ? process.execPath : findSystemNode();
}

function resolveKimiEntryTarget(input: {
  readonly resolvedCommand: string;
  readonly args: readonly string[];
  readonly projectRoot: string;
}): {
  readonly entry: string;
  readonly restArgs: string[];
  readonly isNodeBinary: boolean;
  readonly isCmdShim: boolean;
  readonly preferredNode: string | null;
} | null {
  const isNodeBinary = /^node(?:\.exe)?$/i.test(basename(input.resolvedCommand));
  if (isNodeBinary) {
    const script = input.args[0];
    if (!script || script.startsWith('-')) return null;
    return {
      entry: realpathSync(resolve(input.projectRoot, script)),
      restArgs: input.args.slice(1),
      isNodeBinary: true,
      isCmdShim: false,
      preferredNode: null,
    };
  }
  const isCmdShim = /\.cmd$/i.test(input.resolvedCommand);
  if (isCmdShim) {
    const standardShim = parseStandardNpmKimiCmdShim(input.resolvedCommand);
    if (!standardShim) return null;
    return {
      entry: realpathSync(standardShim.entryPath),
      restArgs: [...input.args],
      isNodeBinary: false,
      isCmdShim: true,
      preferredNode: standardShim.siblingNode,
    };
  }
  return {
    entry: realpathSync(input.resolvedCommand),
    restArgs: [...input.args],
    isNodeBinary: false,
    isCmdShim: false,
    preferredNode: null,
  };
}

function buildKimiPreloadUrl(preloadBaseUrl: string, mcpPolicy?: KimiAcpMcpPolicy): string {
  if (!mcpPolicy) return preloadBaseUrl;
  const url = new URL(preloadBaseUrl);
  url.searchParams.set('mcpSupport', mcpPolicy.mcpSupport ? '1' : '0');
  return url.href;
}

/** True when prepared ACP spawn args actually carry Clowder AI's Kimi preload hook. */
export function isKimiPreloadLaunchArgs(args: readonly string[] | undefined): boolean {
  if (!args || args.length < 2 || args[0] !== '--import') return false;
  if (!existsSync(PRELOAD_PATH)) return false;
  try {
    const preloadBaseUrl = pathToFileURL(realpathSync(PRELOAD_PATH)).href;
    const specifier = args[1] ?? '';
    return specifier === preloadBaseUrl || specifier.startsWith(`${preloadBaseUrl}?`);
  } catch {
    return false;
  }
}

/**
 * Wrap Node-based `@moonshot-ai/kimi-code` (>= 2.7.0) ACP launches with an
 * argv-only ESM `--import` preload so `AgentLoopService.initializeLoop()`
 * awaits `mcpHandle.ready` before freezing `loop.state.profile.tools`.
 *
 * Uses argv `--import` (never `NODE_OPTIONS`) so no child processes (stdio MCP
 * servers or shell commands) inherit the hook, leaves older versions (e.g.
 * 2.3.1 scoped-member admission), custom `.cmd` wrappers, and mock/non-Node/
 * non-ACP launches untouched, and unwraps only equivalent standard npm `.cmd`
 * shims while preserving sibling `node.exe` precedence.
 */
export function prepareKimiAcpMcpLaunch(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly projectRoot: string;
  readonly mcpPolicy?: KimiAcpMcpPolicy;
}): KimiAcpLaunchCommand {
  const unchanged = (): KimiAcpLaunchCommand => ({
    command: input.command,
    args: [...input.args],
  });

  if (!existsSync(PRELOAD_PATH)) return unchanged();
  const preloadBaseUrl = pathToFileURL(realpathSync(PRELOAD_PATH)).href;
  if (input.args.some((arg) => arg === preloadBaseUrl || arg.startsWith(`${preloadBaseUrl}?`))) {
    return unchanged();
  }
  const preloadUrl = buildKimiPreloadUrl(preloadBaseUrl, input.mcpPolicy);

  try {
    const resolvedCommand = resolveCliCommand(input.command) ?? input.command;
    const target = resolveKimiEntryTarget({
      resolvedCommand,
      args: input.args,
      projectRoot: input.projectRoot,
    });
    if (!target || target.restArgs[0] !== 'acp' || !isAffectedKimiCodeEntry(target.entry)) {
      return unchanged();
    }
    const nodeBinary = resolveNodeExecutable(resolvedCommand, target);
    if (!nodeBinary) return unchanged();

    return {
      command: nodeBinary,
      args: ['--import', preloadUrl, target.entry, ...target.restArgs],
    };
  } catch {
    return unchanged();
  }
}
