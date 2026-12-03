/**
 * Capability Orchestrator — F041 配置编排器
 *
 * 读取 `.cat-cafe/capabilities.json` 唯一真相源，
 * 结合 catRegistry 的 provider 映射，
 * 解析所有成员共用的 MCP 能力；载体在每次调用时生成配置。
 *
 * 首次运行时自动从现有 CLI 配置中发现外部 MCP 服务器，
 * 连同 Clowder AI 自有 MCP 一起写入 capabilities.json。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type {
  CapabilitiesConfig,
  CapabilityConfigUnreadableCause,
  CapabilityEntry,
  CapabilitySourceVariant,
  McpServerDescriptor,
} from '@cat-cafe/shared';
import { catRegistry } from '@cat-cafe/shared';
import { resolveKimiRuntimePaths } from '../../utils/kimi-cli-runtime.js';
import { resolveCatCafeSkillsSource } from '../../utils/skill-source.js';
import { configEventBus, createChangeSetId } from '../config-event-bus.js';
import { migrateCapabilitiesV1ToV2 } from '../governance/capabilities-migration.js';
import { invocationPluginMcpConfig, projectInvocationPluginMcp } from './invocation-plugin-mcp-view.js';
import {
  cleanStaleClaudeProjectOverrides,
  readAntigravityMcpConfig,
  readClaudeMcpConfig,
  readCodexMcpConfig,
  readGeminiMcpConfig,
  readKimiMcpConfig,
} from './mcp-config-adapters.js';
import { CAT_CAFE_SPLIT_ENTRYPOINTS } from './mcp-constants.js';
import {
  isRetiredGithubMcpCapability,
  isRetiredGithubMcpDescriptor,
  retireGithubMcpCapabilities,
} from './retired-github-mcp.js';

// #712: Re-export shared MCP constants from mcp-constants.ts (single source of truth).
// Consumers import from this file for backwards compatibility.
export {
  CAT_CAFE_SPLIT_ENTRYPOINTS,
  expandManagedMcpNamesForUserMerge,
  MCP_CALLBACK_ENV_KEYS,
  resolveCatCafeNodeCommand,
  SENSITIVE_KEY_PATTERNS,
  summarizeMcpInjection,
} from './mcp-constants.js';

// ────────── F146: Per-project mutex for capability config writes ──────────

const capabilityLocks = new Map<string, Promise<unknown>>();
const capabilityLockContext = new AsyncLocalStorage<Set<string>>();

export function withCapabilityLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  const heldLocks = capabilityLockContext.getStore();
  if (heldLocks?.has(projectRoot)) {
    return Promise.resolve().then(fn);
  }

  const prev = capabilityLocks.get(projectRoot) ?? Promise.resolve();
  const run = () => {
    const nextHeldLocks = new Set(heldLocks ?? []);
    nextHeldLocks.add(projectRoot);
    return capabilityLockContext.run(nextHeldLocks, fn);
  };
  const next = prev.then(run, run);
  capabilityLocks.set(projectRoot, next);
  const cleanup = () => {
    if (capabilityLocks.get(projectRoot) === next) capabilityLocks.delete(projectRoot);
  };
  next.then(cleanup, cleanup);
  return next;
}

// ────────── Constants ──────────

const CAPABILITIES_FILENAME = 'capabilities.json';
const CONFIG_SUBDIR = '.cat-cafe';
const MCP_RESOLVED_FILENAME = 'mcp-resolved.json';

const ANTIGRAVITY_IDE_EXTENSIONS_DIR = resolve(homedir(), '.antigravity-ide/extensions');
const PENCIL_EXTENSIONS_DIR = resolve(homedir(), '.antigravity/extensions');
const VSCODE_EXTENSIONS_DIR = resolve(homedir(), '.vscode/extensions');
const CURSOR_EXTENSIONS_DIR = resolve(homedir(), '.cursor/extensions');
const VSCODE_INSIDERS_EXTENSIONS_DIR = resolve(homedir(), '.vscode-insiders/extensions');
const PENCIL_DIR_PREFIX = 'highagency.pencildev-';
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z\d+.-]*:\/\//;
const SCHEME_LIKE_SPEC_RE = /^[A-Za-z][A-Za-z\d+.-]*:[^\\/]/;
const LOCAL_ARTIFACT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
  '.json',
  '.yaml',
  '.yml',
  '.py',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.cmd',
  '.bat',
]);
/** @internal Exported for testing only */
export function getPencilBinarySuffix(): string {
  const os = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'darwin';
  const arch = process.arch === 'x64' ? 'x64' : 'arm64';
  const ext = process.platform === 'win32' ? '.exe' : '';
  return `out/mcp-server-${os}-${arch}${ext}`;
}
/** @internal Exported for testing only */
export const PENCIL_BINARY_SUFFIX = getPencilBinarySuffix();

type ResolvedMcpStatus = 'resolved' | 'unresolved';

export interface ResolvedMcpStateEntry {
  resolver: string;
  status: ResolvedMcpStatus;
  command?: string;
  args?: string[];
}

export type ResolvedMcpState = Record<string, ResolvedMcpStateEntry>;

interface PencilResolveOptions {
  env?: NodeJS.ProcessEnv;
  projectRoot?: string;
  antigravityIdeDir?: string;
  antigravityDir?: string;
  vscodeDir?: string;
  cursorDir?: string;
  vscodeInsidersDir?: string;
}

type PencilCommandResolution = { command: string; args: string[] } | null;
type PencilCommandResolver = (options?: PencilResolveOptions) => Promise<PencilCommandResolution>;
type PencilApp = 'antigravity_ide' | 'antigravity' | 'visual_studio_code' | 'vscode';
type PencilAppFamily = 'antigravity' | 'vscode';
interface PencilInstallCandidate {
  app: PencilApp;
  binaryPath: string;
  dirName: string;
}

/**
 * Parse semver-like version from a Pencil extension directory name.
 * e.g. "highagency.pencildev-0.6.33-universal" → [0, 6, 33]
 * Returns [0, 0, 0] if parsing fails (sorts to the bottom).
 * @internal Exported for testing only
 */
export function parsePencilVersion(dirName: string): [number, number, number] {
  const withoutPrefix = dirName.slice(PENCIL_DIR_PREFIX.length);
  const match = withoutPrefix.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Compare two Pencil extension directory names by semver.
 * @internal Exported for testing only
 */
export function comparePencilDirs(a: string, b: string): number {
  const va = parsePencilVersion(a);
  const vb = parsePencilVersion(b);
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  return 0;
}

/** Check if a descriptor has a usable transport (stdio command, local resolver, or streamableHttp URL). */
export function hasUsableTransport(desc: {
  command?: string;
  resolver?: string;
  transport?: string;
  url?: string;
}): boolean {
  if (desc.transport === 'streamableHttp') {
    return typeof desc.url === 'string' && desc.url.trim().length > 0;
  }
  if (typeof desc.resolver === 'string' && desc.resolver.trim().length > 0) {
    return true;
  }
  return typeof desc.command === 'string' && desc.command.trim().length > 0;
}

export interface RequiredMcpStatus {
  id: string;
  status: 'ready' | 'missing' | 'unresolved';
  reason: string;
}

function resolveHomeDir(env?: NodeJS.ProcessEnv): string {
  return env?.HOME || env?.USERPROFILE || homedir();
}

function resolveLocalPath(projectRoot: string, value: string, env?: NodeJS.ProcessEnv): string {
  const resolvedHome = resolveHomeDir(env);
  if (value === '~') return resolvedHome;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(resolvedHome, value.slice(2));
  }
  if (WINDOWS_DRIVE_PATH_RE.test(value) || value.startsWith('/') || value.startsWith('\\')) {
    return value;
  }
  return resolve(projectRoot, value);
}

function isExecutableCommandPath(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return false;
    if (process.platform === 'win32') return true;
    return (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function resolveCommandOnPath(command: string): string | null {
  const pathEntries = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  if (pathEntries.length === 0) return null;

  const suffixes =
    process.platform === 'win32'
      ? extname(command)
        ? ['']
        : (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map((entry) => entry.trim())
            .filter(Boolean)
      : [''];

  for (const dir of pathEntries) {
    for (const suffix of suffixes) {
      const candidate = join(dir, `${command}${suffix}`);
      if (isExecutableCommandPath(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function commandExists(projectRoot: string, command: string, env?: NodeJS.ProcessEnv): boolean {
  if (!command) return false;
  if (command.includes('/') || command.includes('\\') || command.startsWith('.') || command.startsWith('~')) {
    return isExecutableCommandPath(resolveLocalPath(projectRoot, command, env));
  }
  return resolveCommandOnPath(command) !== null;
}

function extractArtifactCandidate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const equalIndex = trimmed.indexOf('=');
  if (trimmed.startsWith('--') && equalIndex > 2 && equalIndex < trimmed.length - 1) {
    return trimmed.slice(equalIndex + 1);
  }
  return trimmed;
}

function isLikelyPackageSpecifier(value: string): boolean {
  return (
    value.startsWith('@') ||
    (SCHEME_LIKE_SPEC_RE.test(value) && !WINDOWS_DRIVE_PATH_RE.test(value) && !value.startsWith('~/'))
  );
}

function isLocalArtifactArg(value: unknown): boolean {
  const candidate = extractArtifactCandidate(value);
  if (!candidate || candidate.startsWith('-')) return false;
  if (URL_SCHEME_RE.test(candidate)) return false;
  if (isLikelyPackageSpecifier(candidate)) return false;
  if (
    candidate.startsWith('.') ||
    candidate.startsWith('~') ||
    candidate.startsWith('/') ||
    candidate.startsWith('\\') ||
    WINDOWS_DRIVE_PATH_RE.test(candidate)
  ) {
    return true;
  }
  if (candidate.includes('/') || candidate.includes('\\')) return true;
  return LOCAL_ARTIFACT_EXTENSIONS.has(extname(candidate).toLowerCase());
}

function referencedArtifactExists(projectRoot: string, args: unknown[] | undefined, env?: NodeJS.ProcessEnv): boolean {
  if (!Array.isArray(args)) return true;
  const artifactArgs = args.filter(isLocalArtifactArg).map(extractArtifactCandidate);
  if (artifactArgs.length === 0) return true;
  return artifactArgs.every(
    (artifactArg) => artifactArg && existsSync(resolveLocalPath(projectRoot, artifactArg, env)),
  );
}

export async function resolveRequiredMcpStatus(
  mcpId: string,
  options: {
    capabilities?: CapabilitiesConfig | null;
    env?: NodeJS.ProcessEnv;
    projectRoot?: string;
  } = {},
): Promise<RequiredMcpStatus> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const capability = options.capabilities?.capabilities?.find((entry) => entry.id === mcpId && entry.type === 'mcp');
  if (!capability || (capability.globalEnabled ?? true) === false || !capability.mcpServer) {
    return {
      id: mcpId,
      status: 'missing',
      reason:
        (capability?.globalEnabled ?? true) === false
          ? 'declared but disabled in capabilities.json'
          : 'not declared in capabilities.json',
    };
  }

  if (capability.mcpServer.resolver === 'pencil') {
    const resolved = await resolvePencilCommand({ env: options.env, projectRoot });
    return resolved
      ? { id: mcpId, status: 'ready', reason: `resolved via ${resolved.args?.[1] ?? 'resolver'}` }
      : { id: mcpId, status: 'unresolved', reason: 'resolver declared but no local Pencil installation found' };
  }

  const command = capability.mcpServer.command?.trim() ?? '';
  if (command && !commandExists(projectRoot, command, options.env)) {
    return {
      id: mcpId,
      status: 'unresolved',
      reason: `command not found: ${command}`,
    };
  }

  if (!referencedArtifactExists(projectRoot, capability.mcpServer.args, options.env)) {
    return {
      id: mcpId,
      status: 'unresolved',
      reason: 'command args reference missing local artifact',
    };
  }

  if (hasUsableTransport(capability.mcpServer)) {
    return {
      id: mcpId,
      status: 'ready',
      reason:
        capability.mcpServer.transport === 'streamableHttp'
          ? `remote ${capability.mcpServer.url?.trim() ?? ''}`.trim()
          : `stdio ${capability.mcpServer.command?.trim() ?? ''}`.trim(),
    };
  }

  return {
    id: mcpId,
    status: 'unresolved',
    reason: 'declared but missing usable command/url',
  };
}

type DiscoveredMcpLike = Pick<McpServerDescriptor, 'name' | 'enabled' | 'transport'>;

function shouldReplaceDiscoveredMcpServer<T extends DiscoveredMcpLike>(existing: T, incoming: T): boolean {
  if (existing.transport === 'streamableHttp' && incoming.transport !== 'streamableHttp') {
    return incoming.enabled !== false || existing.enabled !== true;
  }
  return existing.enabled === false && incoming.enabled !== false;
}

export function deduplicateDiscoveredMcpServers<T extends DiscoveredMcpLike>(servers: readonly T[]): T[] {
  const byName = new Map<string, T>();
  for (const server of servers) {
    const existing = byName.get(server.name);
    if (!existing || shouldReplaceDiscoveredMcpServer(existing, server)) {
      byName.set(server.name, server);
    }
  }
  return [...byName.values()];
}

/** Normalize a raw app name to the PencilApp union. Returns undefined for unknown values. */
function normalizePencilApp(raw?: string): PencilApp | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === 'antigravity_ide') return 'antigravity_ide';
  if (v === 'antigravity') return 'antigravity_ide';
  if (v === 'visual_studio_code') return 'visual_studio_code';
  if (v === 'vscode' || v === 'vscode-insiders') return 'visual_studio_code';
  if (v === 'cursor') return 'vscode';
  return undefined;
}

function pencilAppFamily(app: PencilApp): PencilAppFamily {
  return app === 'antigravity' || app === 'antigravity_ide' ? 'antigravity' : 'vscode';
}

function inferPencilApp(command: string, envApp?: string): PencilApp {
  const normalized = normalizePencilApp(envApp);
  if (normalized) return normalized;
  if (
    command.includes(`${sep}.antigravity-ide${sep}extensions${sep}`) ||
    command.includes('/.antigravity-ide/extensions/')
  ) {
    return 'antigravity_ide';
  }
  if (command.includes(`${sep}.vscode${sep}extensions${sep}`) || command.includes('/.vscode/extensions/')) {
    return 'visual_studio_code';
  }
  if (
    command.includes(`${sep}.cursor${sep}extensions${sep}`) ||
    command.includes(`${sep}.vscode-insiders${sep}extensions${sep}`) ||
    command.includes('/.cursor/extensions/') ||
    command.includes('/.vscode-insiders/extensions/')
  ) {
    return 'vscode';
  }
  return 'antigravity';
}

async function collectAccessiblePencilCandidates(
  extensionsDir: string,
  app: PencilApp,
): Promise<PencilInstallCandidate[]> {
  try {
    const entries = await readdir(extensionsDir);
    const pencilDirs = entries.filter((e) => e.startsWith(PENCIL_DIR_PREFIX)).sort(comparePencilDirs);
    const candidates: PencilInstallCandidate[] = [];
    for (const dirName of pencilDirs) {
      const binaryPath = resolve(extensionsDir, dirName, PENCIL_BINARY_SUFFIX);
      if (!isExecutableCommandPath(binaryPath)) {
        continue;
      }
      try {
        candidates.push({ app, binaryPath, dirName });
      } catch {
        // Skip incomplete installs; a newer directory may exist without a usable binary.
      }
    }
    return candidates;
  } catch {
    return [];
  }
}

export async function resolvePencilCommand(
  options: PencilResolveOptions = {},
): Promise<{ command: string; args: string[] } | null> {
  const env = options.env ?? process.env;
  const projectRoot = options.projectRoot ?? process.cwd();
  const explicitCommand = env.PENCIL_MCP_BIN?.trim();
  if (explicitCommand) {
    const resolvedCommand = resolveLocalPath(projectRoot, explicitCommand, env);
    if (!isExecutableCommandPath(resolvedCommand)) {
      return null;
    }
    const app = inferPencilApp(resolvedCommand, env.PENCIL_MCP_APP);
    return { command: resolvedCommand, args: ['--app', app] };
  }

  const allCandidates = (
    await Promise.all([
      collectAccessiblePencilCandidates(options.antigravityIdeDir ?? ANTIGRAVITY_IDE_EXTENSIONS_DIR, 'antigravity_ide'),
      collectAccessiblePencilCandidates(options.antigravityDir ?? PENCIL_EXTENSIONS_DIR, 'antigravity'),
      collectAccessiblePencilCandidates(options.vscodeDir ?? VSCODE_EXTENSIONS_DIR, 'visual_studio_code'),
      collectAccessiblePencilCandidates(options.cursorDir ?? CURSOR_EXTENSIONS_DIR, 'vscode'),
      collectAccessiblePencilCandidates(options.vscodeInsidersDir ?? VSCODE_INSIDERS_EXTENSIONS_DIR, 'vscode'),
    ])
  )
    .flat()
    .sort((a, b) => {
      const versionCmp = comparePencilDirs(a.dirName, b.dirName);
      if (versionCmp !== 0) return versionCmp;
      // Tie-break: prefer the current Antigravity IDE host, then the legacy
      // Antigravity host, over general-purpose editors.
      const appPriority: Record<PencilApp, number> = {
        vscode: 0,
        visual_studio_code: 1,
        antigravity: 2,
        antigravity_ide: 3,
      };
      return appPriority[a.app] - appPriority[b.app];
    });

  // A canonical host id names one live editor socket, so prefer that exact
  // installation even when a legacy sibling has a higher extension version.
  // Legacy aliases select a compatible editor family. If neither is installed,
  // fall back to any usable Pencil host rather than disabling the capability.
  const rawPreferredApp = env.PENCIL_MCP_APP?.trim().toLowerCase();
  const preferredApp = normalizePencilApp(rawPreferredApp);
  const preferredFamily = preferredApp ? pencilAppFamily(preferredApp) : undefined;
  const canonicalHostSelected = rawPreferredApp === 'antigravity_ide' || rawPreferredApp === 'visual_studio_code';
  const exactCandidates = canonicalHostSelected
    ? allCandidates.filter((candidate) => candidate.app === preferredApp)
    : [];
  const familyCandidates = preferredFamily
    ? allCandidates.filter((candidate) => pencilAppFamily(candidate.app) === preferredFamily)
    : [];
  const candidates =
    exactCandidates.length > 0 ? exactCandidates : familyCandidates.length > 0 ? familyCandidates : allCandidates;

  const latest = candidates[candidates.length - 1];
  if (latest) {
    return { command: latest.binaryPath, args: ['--app', latest.app] };
  }

  return null;
}

/**
 * Resolve the latest Pencil MCP binary path by scanning env override,
 * ~/.antigravity/extensions/, then ~/.vscode/extensions/.
 * Returns null if no installation is found.
 */
export async function resolvePencilBinary(options: PencilResolveOptions = {}): Promise<string | null> {
  const resolved = await resolvePencilCommand(options);
  return resolved?.command ?? null;
}

// ────────── Core: Read / Write capabilities.json ──────────

/** Normalize and validate that a path stays within the project tree. */
function safePath(projectRoot: string, ...segments: string[]): string {
  const root = resolve(projectRoot);
  const normalized = resolve(root, ...segments);
  const rel = relative(root, normalized);
  if (rel.startsWith(`..${sep}`) || rel === '..') {
    throw new Error(`Path escapes project root: ${normalized}`);
  }
  return normalized;
}

/**
 * Read capabilities.json without side effects. If the file is v1,
 * returns the in-memory v2-migrated form WITHOUT writing back to disk.
 * Use `migrateAndPersistCapabilities()` for explicit owner-gated migration.
 */
export async function readCapabilitiesConfig(projectRoot: string): Promise<CapabilitiesConfig | null> {
  const state = await readCapabilitiesConfigState(projectRoot);
  return state.kind === 'present' ? state.config : null;
}

/**
 * What reading capabilities.json actually found.
 *
 * `readCapabilitiesConfig` answers `null` both when the file does not exist and
 * when it exists but cannot be parsed. Its writers are fine with that -- they
 * are about to bootstrap either way -- but a reader reporting what the home has
 * must not: "this project has no capability config" is a fact, while "there is
 * a config and I could not read it" is an unknown, and a cat told the first when
 * the second is true would describe an empty home that is not empty.
 */
export type CapabilitiesConfigState =
  | { readonly kind: 'present'; readonly path: string; readonly sha256: string; readonly config: CapabilitiesConfig }
  | { readonly kind: 'absent'; readonly path: string }
  | {
      readonly kind: 'unreadable';
      readonly path: string;
      readonly cause: CapabilityConfigUnreadableCause;
      /** errno code only (e.g. `EACCES`) — never an error message, which can quote file bytes. */
      readonly errno?: string;
    };

export function capabilitiesConfigPath(projectRoot: string): string {
  return safePath(projectRoot, CONFIG_SUBDIR, CAPABILITIES_FILENAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read-only: never creates, migrates on disk, or rewrites the file. */
export async function readCapabilitiesConfigState(projectRoot: string): Promise<CapabilitiesConfigState> {
  const filePath = capabilitiesConfigPath(projectRoot);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException | undefined)?.code;
    if (errno === 'ENOENT') return { kind: 'absent', path: filePath };
    return { kind: 'unreadable', path: filePath, cause: 'io_error', ...(errno ? { errno } : {}) };
  }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  let data: CapabilitiesConfig;
  try {
    data = JSON.parse(raw) as CapabilitiesConfig;
  } catch {
    // The parser's message quotes the bytes around the error; only the cause leaves.
    return { kind: 'unreadable', path: filePath, cause: 'parse_error' };
  }
  if (
    !isPlainObject(data) ||
    (data.version !== 1 && data.version !== 2) ||
    !Array.isArray(data.capabilities) ||
    // Every consumer below reads fields off each entry; a null or scalar entry
    // is a shape we do not understand, not an exception (review R2 P1-3).
    !data.capabilities.every(isPlainObject)
  ) {
    return { kind: 'unreadable', path: filePath, cause: 'unsupported_shape' };
  }
  let config: CapabilitiesConfig;
  if (data.version === 1) {
    try {
      config = await migrateCapabilitiesV1ToV2(projectRoot, data, await resolveCatCafeSkillsSource());
    } catch {
      return { kind: 'unreadable', path: filePath, cause: 'unsupported_shape' };
    }
  } else {
    config = data;
  }
  // F228/F249: Fill globalEnabled for entries that lack it (field migration).
  // Client-side app — we migrate once at read time, no runtime compat needed.
  for (const cap of config.capabilities) {
    if (cap.globalEnabled === undefined && cap.enabled !== undefined) {
      cap.globalEnabled = cap.enabled;
    }
  }
  return { kind: 'present', path: filePath, sha256, config };
}

/**
 * F228: Explicit owner-gated v1→v2 migration. Reads capabilities.json,
 * migrates if v1, and persists the migrated config back to disk.
 * Should only be called from write paths (bootstrap, PATCH, sync).
 */
export async function migrateAndPersistCapabilities(projectRoot: string): Promise<CapabilitiesConfig | null> {
  const filePath = safePath(projectRoot, CONFIG_SUBDIR, CAPABILITIES_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf-8');
    const data = JSON.parse(raw) as CapabilitiesConfig;
    if ((data.version !== 1 && data.version !== 2) || !Array.isArray(data.capabilities)) return null;
    if (data.version === 1) {
      const migrated = await migrateCapabilitiesV1ToV2(projectRoot, data, await resolveCatCafeSkillsSource());
      try {
        await writeCapabilitiesConfig(projectRoot, migrated);
      } catch (err) {
        console.warn(`[capabilities] Failed to persist v1->v2 migration for ${projectRoot}: ${(err as Error).message}`);
      }
      return migrated;
    }
    // F228/F249: Fill globalEnabled for entries that lack it (field migration).
    // Client-side app — we migrate once at init, no runtime compat needed.
    let needsPersist = false;
    for (const cap of data.capabilities) {
      if (cap.globalEnabled === undefined && cap.enabled !== undefined) {
        cap.globalEnabled = cap.enabled;
        needsPersist = true;
      }
    }
    if (needsPersist) {
      try {
        await writeCapabilitiesConfig(projectRoot, data);
      } catch (err) {
        console.warn(
          `[capabilities] Failed to persist globalEnabled migration for ${projectRoot}: ${(err as Error).message}`,
        );
      }
    }
    return data;
  } catch {
    return null;
  }
}

function notifyCapabilitiesConfigChanged(projectRoot: string): void {
  configEventBus.emitChange({
    source: 'capabilities',
    scope: 'domain',
    changedKeys: [resolve(projectRoot)],
    changeSetId: createChangeSetId(),
    timestamp: Date.now(),
  });
}

export async function writeCapabilitiesConfig(projectRoot: string, config: CapabilitiesConfig): Promise<void> {
  const dir = safePath(projectRoot, CONFIG_SUBDIR);
  await mkdir(dir, { recursive: true });
  const filePath = safePath(projectRoot, CONFIG_SUBDIR, CAPABILITIES_FILENAME);
  // #712 review P1-2: atomic write — temp file + rename prevents TOCTOU / partial-write corruption
  // Use PID + UUID to ensure uniqueness across concurrent async writes within the same process.
  // PID-only caused ENOENT when multiple @mentions triggered parallel capability writes (#1049).
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
  await rename(tmpPath, filePath);
  notifyCapabilitiesConfigChanged(projectRoot);
}

function writeCapabilitiesConfigSync(projectRoot: string, config: CapabilitiesConfig): void {
  const dir = safePath(projectRoot, CONFIG_SUBDIR);
  mkdirSync(dir, { recursive: true });
  const filePath = safePath(projectRoot, CONFIG_SUBDIR, CAPABILITIES_FILENAME);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
  notifyCapabilitiesConfigChanged(projectRoot);
}

export function inheritFullyBlockedMcpCapabilitiesForNewCatInConfig(
  config: CapabilitiesConfig,
  newCatId: string,
  existingCatIds: ReadonlySet<string>,
): boolean {
  const existingIds = [...existingCatIds].filter((id) => id !== newCatId);
  if (existingIds.length === 0) return false;

  let changed = false;
  for (const cap of config.capabilities) {
    if (cap.type !== 'mcp' || !Array.isArray(cap.blockedCats)) continue;
    const blocked = new Set(cap.blockedCats);
    if (blocked.has(newCatId)) continue;
    if (!existingIds.every((id) => blocked.has(id))) continue;

    cap.blockedCats = [...cap.blockedCats, newCatId];
    changed = true;
  }

  return changed;
}

export function inheritFullyBlockedMcpCapabilitiesForNewCatsSync(
  projectRoot: string,
  newCatIds: readonly string[],
  existingCatIds: ReadonlySet<string>,
): boolean {
  if (newCatIds.length === 0) return false;

  const filePath = safePath(projectRoot, CONFIG_SUBDIR, CAPABILITIES_FILENAME);
  let config: CapabilitiesConfig;
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf-8')) as CapabilitiesConfig;
    if (data.version !== 2 || !Array.isArray(data.capabilities)) return false;
    config = data;
  } catch {
    return false;
  }

  let changed = false;
  const inheritedIds = new Set(existingCatIds);
  for (const newCatId of newCatIds) {
    if (inheritFullyBlockedMcpCapabilitiesForNewCatInConfig(config, newCatId, inheritedIds)) {
      changed = true;
    }
    inheritedIds.add(newCatId);
  }

  if (changed) writeCapabilitiesConfigSync(projectRoot, config);
  return changed;
}

export async function inheritFullyBlockedMcpCapabilitiesForNewCat(
  projectRoot: string,
  newCatId: string,
  existingCatIds: ReadonlySet<string>,
): Promise<boolean> {
  return withCapabilityLock(projectRoot, async () => {
    const existingIds = [...existingCatIds].filter((id) => id !== newCatId);
    if (existingIds.length === 0) return false;

    const config = await readCapabilitiesConfig(projectRoot);
    if (!config) return false;

    const changed = inheritFullyBlockedMcpCapabilitiesForNewCatInConfig(config, newCatId, new Set(existingIds));

    if (changed) await writeCapabilitiesConfig(projectRoot, config);
    return changed;
  });
}

/**
 * Remove a deleted cat from blockedCats in all MCP entries of a single project.
 *
 * Counterpart to inheritFullyBlockedMcpCapabilitiesForNewCat — when a cat is
 * removed, its ID should not linger in blockedCats arrays. Stale entries are
 * harmless at runtime (unknown IDs are simply ignored) but create confusion
 * in the UI where the ghost ID would still appear in the blocked list.
 */
export async function removeDeletedCatFromBlockedMcps(projectRoot: string, deletedCatId: string): Promise<boolean> {
  return withCapabilityLock(projectRoot, async () => {
    const config = await readCapabilitiesConfig(projectRoot);
    if (!config) return false;

    let changed = false;
    for (const cap of config.capabilities) {
      if (cap.type !== 'mcp' || !Array.isArray(cap.blockedCats)) continue;
      const idx = cap.blockedCats.indexOf(deletedCatId);
      if (idx === -1) continue;

      cap.blockedCats = cap.blockedCats.filter((id) => id !== deletedCatId);
      changed = true;
    }

    if (changed) await writeCapabilitiesConfig(projectRoot, config);
    return changed;
  });
}

export async function readResolvedMcpState(projectRoot: string): Promise<ResolvedMcpState> {
  const filePath = safePath(projectRoot, CONFIG_SUBDIR, MCP_RESOLVED_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf-8');
    const data = JSON.parse(raw) as ResolvedMcpState;
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export async function writeResolvedMcpState(projectRoot: string, state: ResolvedMcpState): Promise<void> {
  const dir = safePath(projectRoot, CONFIG_SUBDIR);
  await mkdir(dir, { recursive: true });
  const filePath = safePath(projectRoot, CONFIG_SUBDIR, MCP_RESOLVED_FILENAME);
  await writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
}

// ────────── Discovery: Bootstrap from existing CLI configs ──────────

export interface DiscoveryPaths {
  claudeConfig: string; // e.g. <projectRoot>/.mcp.json
  codexConfig: string; // e.g. <projectRoot>/.codex/config.toml
  geminiConfig: string; // e.g. <projectRoot>/.gemini/settings.json
  kimiConfig: string; // e.g. <projectRoot>/.kimi-code/mcp.json
  antigravityConfig?: string; // e.g. ~/.gemini/antigravity/mcp_config.json
}

const MCP_DISCOVERY_VERSION = 2;

export function projectMcpDiscoveryPaths(projectRoot: string): DiscoveryPaths {
  return {
    claudeConfig: join(projectRoot, '.mcp.json'),
    codexConfig: join(projectRoot, '.codex', 'config.toml'),
    geminiConfig: join(projectRoot, '.gemini', 'settings.json'),
    kimiConfig: join(projectRoot, '.kimi-code', 'mcp.json'),
  };
}

/** Start with user declarations, then overlay project declarations for the same CLI source. */
async function discoverProjectAndUserMcpServers(projectPaths: DiscoveryPaths, home: string) {
  const [userTagged, projectTagged] = await Promise.all([
    discoverExternalMcpServersTagged({
      ...projectMcpDiscoveryPaths(home),
      claudeConfig: join(home, '.claude', 'mcp.json'),
      kimiConfig: join(resolveKimiRuntimePaths(process.env, home).shareDir, 'mcp.json'),
      antigravityConfig: join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    }),
    discoverExternalMcpServersTagged(projectPaths),
  ]);
  const desired = new Map<string, TaggedMcpServer>();
  for (const tagged of [...userTagged, ...projectTagged]) {
    const name = tagged.server.name;
    const sources = new Map(desired.get(name)?.sources.map((source) => [source.discoveredFrom, source]));
    for (const source of tagged.sources) sources.set(source.discoveredFrom, source);
    desired.set(name, { ...tagged, sources: [...sources.values()] });
  }
  return desired;
}

type McpDiscoveryMode = 'refresh' | 'backfill';

export async function refreshExternalMcpDiscovery(
  config: CapabilitiesConfig,
  projectRoot: string,
  home: string,
  mode: McpDiscoveryMode = 'refresh',
) {
  const desired = await discoverProjectAndUserMcpServers(projectMcpDiscoveryPaths(projectRoot), home);
  const builtins = new Set(['cat-cafe', ...CAT_CAFE_SPLIT_ENTRYPOINTS.keys()]);
  const byId = new Map(config.capabilities.filter((entry) => entry.type === 'mcp').map((entry) => [entry.id, entry]));
  const added: string[] = [];
  const updated: string[] = [];
  for (const [name, tagged] of desired) {
    if (builtins.has(name)) continue;
    const existing = byId.get(name);
    if (existing) {
      if (mergeDiscoveryProvenance(existing, tagged, mode)) updated.push(name);
      continue;
    }
    config.capabilities.push(discoveredMcpEntry(tagged));
    added.push(name);
  }
  return { added, updated, count: added.length + updated.length };
}

/** Import missing sources once without replacing a launch configuration saved by Settings. */
export async function backfillExternalMcpDiscovery(config: CapabilitiesConfig, projectRoot: string, home: string) {
  if ((config.discoveryVersion ?? 0) >= MCP_DISCOVERY_VERSION) return false;
  await refreshExternalMcpDiscovery(config, projectRoot, home, 'backfill');
  config.discoveryVersion = MCP_DISCOVERY_VERSION;
  return true;
}

/**
 * Discover external MCP servers from all CLI configs.
 * Merges by name; if same name appears in multiple, first wins.
 */
export async function discoverExternalMcpServers(paths: DiscoveryPaths): Promise<McpServerDescriptor[]> {
  const tagged = await discoverExternalMcpServersTagged(paths);
  return tagged.map(({ server }) => server);
}

export interface TaggedMcpSource {
  discoveredFrom: string;
  server: McpServerDescriptor;
}

export interface TaggedMcpServer {
  server: McpServerDescriptor;
  /** Source config label, e.g. "claude", "codex", "gemini", "kimi", "antigravity" */
  discoveredFrom: string;
  /** Every source config that declared this name, including the winner. */
  sources: TaggedMcpSource[];
  /** Other labels that also declared this same name; each one is an explicit authorization. */
  alsoDiscoveredFrom?: string[];
}

function sourceVariant(source: TaggedMcpSource): CapabilitySourceVariant {
  const { server } = source;
  return {
    discoveredFrom: source.discoveredFrom,
    enabled: server.enabled !== false,
    mcpServer: {
      command: server.command,
      args: [...(server.args ?? [])],
      ...(server.transport ? { transport: server.transport } : {}),
      ...(server.resolver ? { resolver: server.resolver } : {}),
      ...(server.url ? { url: server.url } : {}),
      ...(server.headers ? { headers: { ...server.headers } } : {}),
      ...(server.env ? { env: { ...server.env } } : {}),
      ...(server.workingDir ? { workingDir: server.workingDir } : {}),
    },
  };
}

function discoveredMcpEntry(tagged: TaggedMcpServer): CapabilityEntry {
  const entry = toCapabilityEntry(tagged.server);
  entry.discoveredFrom = tagged.discoveredFrom;
  const aliases = tagged.sources
    .map((source) => source.discoveredFrom)
    .filter((label) => label !== tagged.discoveredFrom)
    .sort();
  if (aliases.length > 0) entry.discoveredFromAliases = aliases;
  entry.sourceVariants = tagged.sources.map(sourceVariant);
  // The new master switch reflects the entire declaration. Carriers still read their own switch.
  entry.enabled = entry.sourceVariants.some((variant) => variant.enabled);
  return entry;
}

/** Merge a same-name per-source discovery into an existing capability entry. */
export function mergeDiscoveryProvenance(
  existing: CapabilityEntry,
  tagged: TaggedMcpServer,
  mode: McpDiscoveryMode = 'refresh',
): boolean {
  let changed = false;
  const aliases = new Set(existing.discoveredFromAliases ?? []);
  const variants = new Map((existing.sourceVariants ?? []).map((variant) => [variant.discoveredFrom, variant]));
  for (const source of tagged.sources) {
    const previousVariant = variants.get(source.discoveredFrom);
    // The saved base already serves its own carrier if no variant exists.
    if (
      mode === 'backfill' &&
      (previousVariant || (source.discoveredFrom === existing.discoveredFrom && existing.mcpServer))
    )
      continue;
    const previousAliases = aliases.size;
    if (source.discoveredFrom !== existing.discoveredFrom) aliases.add(source.discoveredFrom);
    const variant = sourceVariant(source);
    if (!previousVariant || JSON.stringify(previousVariant) !== JSON.stringify(variant)) {
      variants.set(source.discoveredFrom, variant);
      changed = true;
    } else if (aliases.size !== previousAliases) {
      changed = true;
    }
  }
  if (changed) {
    existing.discoveredFromAliases = [...aliases].sort();
    existing.sourceVariants = [...variants.values()];
  }
  return changed;
}

/**
 * Discover external MCP servers with source tracking.
 * Each server is tagged with which config file it was found in.
 * Dedup uses the same enabled-preference logic as the untagged variant.
 */
export async function discoverExternalMcpServersTagged(paths: DiscoveryPaths): Promise<TaggedMcpServer[]> {
  const [claude, codex, gemini, kimi, antigravity] = await Promise.all([
    readClaudeMcpConfig(paths.claudeConfig),
    readCodexMcpConfig(paths.codexConfig),
    readGeminiMcpConfig(paths.geminiConfig),
    readKimiMcpConfig(paths.kimiConfig),
    paths.antigravityConfig ? readAntigravityMcpConfig(paths.antigravityConfig) : Promise.resolve([]),
  ]);
  const batches: { servers: McpServerDescriptor[]; tag: string }[] = [
    { servers: claude, tag: 'claude' },
    { servers: codex, tag: 'codex' },
    { servers: gemini, tag: 'gemini' },
    { servers: kimi, tag: 'kimi' },
    { servers: antigravity, tag: 'antigravity' },
  ];
  const all: TaggedMcpServer[] = [];
  const sourcesByName = new Map<string, Map<string, McpServerDescriptor>>();
  for (const { servers, tag } of batches) {
    for (const server of servers) {
      if (!hasUsableTransport(server)) continue;
      all.push({ server: { ...server, source: 'external' as const }, discoveredFrom: tag, sources: [] });
      const sources = sourcesByName.get(server.name) ?? new Map<string, McpServerDescriptor>();
      if (!sources.has(tag)) sources.set(tag, { ...server, source: 'external' as const });
      sourcesByName.set(server.name, sources);
    }
  }
  // Deduplicate using the same enabled-preference logic as deduplicateDiscoveredMcpServers.
  const byName = new Map<string, TaggedMcpServer>();
  for (const tagged of all) {
    if (isRetiredGithubMcpDescriptor(tagged.server)) continue;
    const existing = byName.get(tagged.server.name);
    if (!existing || shouldReplaceDiscoveredMcpServer(existing.server, tagged.server)) {
      byName.set(tagged.server.name, tagged);
    }
  }
  // Name-level dedupe must not erase per-source launch configs or the
  // authorization each source config gave explicitly.
  return [...byName.values()].map((tagged) => {
    const sources = [...(sourcesByName.get(tagged.server.name) ?? new Map())].map(
      ([discoveredFrom, server]): TaggedMcpSource => ({ discoveredFrom, server }),
    );
    const aliases = sources
      .map((source) => source.discoveredFrom)
      .filter((label) => label !== tagged.discoveredFrom)
      .sort();
    return {
      ...tagged,
      sources,
      ...(aliases.length > 0 ? { alsoDiscoveredFrom: aliases } : {}),
    };
  });
}

/**
 * Build the Clowder AI own MCP server descriptor.
 * Uses the same resolution logic as ClaudeAgentService.
 */
export function buildCatCafeMcpDescriptor(projectRoot: string): McpServerDescriptor {
  const serverPath = resolve(projectRoot, 'packages/mcp-server/dist/index.js');
  return {
    name: 'cat-cafe',
    command: 'node',
    args: [serverPath],
    enabled: true,
    source: 'cat-cafe',
  };
}

// F193 Phase C: split-only — add cat-cafe-limb (was previously hosted by all-in-one
// `cat-cafe` server only via registerFullToolset). F207 Phase B0 adds the
// finance read-only data plane as its own split server. The split servers
// replace the legacy all-in-one topology for fresh managed installs.
//
// F286/F333 MCP context governance: the six managed splits are NOT one tier.
// `cat-cafe-collab` + `cat-cafe-memory` are the always-present collaboration
// core. The remaining four are optional domain modules: their servers are
// materialized (so enabling the module never needs a reinstall) but start dark
// until the owner or the module explicitly enables them. This is what keeps
// 30 rarely-used tool schemas out of every ordinary conversation.
export const CORE_REQUIRED_SPLIT_IDS = ['cat-cafe-collab', 'cat-cafe-memory'] as const;
export const OPTIONAL_MODULE_SPLIT_IDS = [
  'cat-cafe-signals',
  'cat-cafe-limb',
  'cat-cafe-audio',
  'cat-cafe-finance',
] as const;
const CAT_CAFE_SPLIT_SERVER_IDS = [...CORE_REQUIRED_SPLIT_IDS, ...OPTIONAL_MODULE_SPLIT_IDS] as const;

const OPTIONAL_MODULE_SPLIT_ID_SET: ReadonlySet<string> = new Set(OPTIONAL_MODULE_SPLIT_IDS);

/** True when `id` is an optional domain module rather than the always-on core. */
export function isOptionalModuleSplitId(id: string): boolean {
  return OPTIONAL_MODULE_SPLIT_ID_SET.has(id);
}

// Discovered-from labels are written by `discoverExternalMcpServersTagged`.
// They name the CLI whose config file carried the server, so the owner carrier
// is derivable without guessing. Unknown labels intentionally have no owner:
// those keep the historical behavior instead of silently disappearing.
const DISCOVERED_FROM_CLIENT_ID: Readonly<Record<string, string>> = {
  claude: 'anthropic',
  codex: 'openai',
  gemini: 'google',
  antigravity: 'antigravity',
  kimi: 'kimi',
};

/**
 * Source-isolation guard for discovered external MCP servers.
 *
 * A server discovered from one CLI's config must not be auto-broadcast to a
 * different carrier (the reported `node_repl` leak: discoveredFrom "codex"
 * appeared in DSH/Claude tool surfaces). Explicit cross-carrier opt-in on the
 * capability, or the user's own project `.mcp.json`, remains the escape hatch.
 * Entries without a proven owner keep the previous behavior.
 */
export function isExternalMcpServerAllowedForCarrier(
  cap: Pick<
    CapabilityEntry,
    'source' | 'discoveredFrom' | 'discoveredFromAliases' | 'sourceVariants' | 'allowCrossCarrier'
  >,
  clientId: string | undefined,
): boolean {
  if (cap.source !== 'external') return true;
  if (cap.allowCrossCarrier === true) return true;
  const labels = [
    ...new Set([
      ...(cap.discoveredFrom ? [cap.discoveredFrom] : []),
      ...(cap.discoveredFromAliases ?? []),
      ...(cap.sourceVariants?.map((variant) => variant.discoveredFrom) ?? []),
    ]),
  ];
  if (labels.length === 0) return true;
  const owners = labels
    .map((label) => DISCOVERED_FROM_CLIENT_ID[label])
    .filter((owner): owner is string => owner !== undefined);
  if (owners.length === 0 || !clientId) return true;
  return owners.includes(clientId);
}

/**
 * Resolve the launch config + switch of the source variant that owns this
 * carrier. Returns `undefined` when the capability has no per-source variants
 * (legacy configs) or when cross-carrier sharing was explicitly opted in.
 */
export function resolveDiscoveredVariant(
  cap: Pick<CapabilityEntry, 'source' | 'sourceVariants' | 'allowCrossCarrier'>,
  clientId: string | undefined,
): { readonly mcpServer: CapabilitySourceVariant['mcpServer']; readonly enabled: boolean } | undefined {
  if (cap.source !== 'external' || !cap.sourceVariants?.length) return undefined;
  if (cap.allowCrossCarrier === true) return undefined;
  if (!clientId) return undefined;
  const variant = cap.sourceVariants.find(
    (candidate) => DISCOVERED_FROM_CLIENT_ID[candidate.discoveredFrom] === clientId,
  );
  return variant ? { mcpServer: variant.mcpServer, enabled: variant.enabled } : undefined;
}

/** Client (carrier) id for a cat, or undefined when the cat is unknown. */
export function resolveClientIdForCat(catId: string): string | undefined {
  return catRegistry.tryGet(catId)?.config.clientId;
}

const CAT_CAFE_SUPPLEMENTAL_SPLIT_SERVERS = [
  { id: 'cat-cafe-limb', entrypoint: 'limb.js' },
  { id: 'cat-cafe-audio', entrypoint: 'audio.js' },
  { id: 'cat-cafe-finance', entrypoint: 'finance.js' },
] as const;

/**
 * Resolve the runtime binary root (where Clowder AI MCP server code lives).
 * codex peer review (PR #1414): explicit `opts.catCafeRepoRoot` from the
 * production route is auto-detected via `resolveMainRepoPath()` (first git
 * worktree line), which returns the canonical main repo even when API is
 * running from the runtime worktree. Therefore `CAT_CAFE_RUNTIME_ROOT` must
 * win over the explicit caller — env is the runtime-startup-explicit override
 * of the auto-detection.
 *
 * Order of precedence:
 *   1. CAT_CAFE_RUNTIME_ROOT env (highest — runtime startup script exports
 *      `$RUNTIME_DIR` here so MCP config always points at the actual running
 *      binary, regardless of what the calling route auto-detected)
 *   2. explicit `catCafeRepoRoot` opt (typically `resolveMainRepoPath()` from
 *      `routes/capabilities.ts`; correct in dev mode but stale in runtime mode
 *      until env overrides)
 *   3. process.cwd() fallback (the API process's cwd is by definition the
 *      binary location when no explicit signal is set)
 */
export function resolveBinaryRoot(explicit?: string): string {
  const runtimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT?.trim();
  if (runtimeRoot) return runtimeRoot;
  if (explicit) return explicit;
  return process.cwd();
}

function buildCatCafeSplitMcpDescriptors(binaryRoot: string): McpServerDescriptor[] {
  return [
    {
      name: 'cat-cafe-collab',
      command: 'node',
      args: [resolve(binaryRoot, 'packages/mcp-server/dist/collab.js')],
      enabled: true,
      source: 'cat-cafe',
    },
    {
      name: 'cat-cafe-memory',
      command: 'node',
      args: [resolve(binaryRoot, 'packages/mcp-server/dist/memory.js')],
      enabled: true,
      source: 'cat-cafe',
    },
    {
      name: 'cat-cafe-signals',
      command: 'node',
      args: [resolve(binaryRoot, 'packages/mcp-server/dist/signals.js')],
      // Optional module: materialized but dark until explicitly enabled.
      enabled: false,
      source: 'cat-cafe',
    },
    {
      // F193 Phase C: limb tools get their own namespace (布偶猫专属能力).
      name: 'cat-cafe-limb',
      command: 'node',
      args: [resolve(binaryRoot, 'packages/mcp-server/dist/limb.js')],
      // Optional module: materialized but dark until explicitly enabled.
      enabled: false,
      source: 'cat-cafe',
    },
    {
      // F195: audio capture/transcription tools get their own split server.
      name: 'cat-cafe-audio',
      command: 'node',
      args: [resolve(binaryRoot, 'packages/mcp-server/dist/audio.js')],
      // Optional module: materialized but dark until explicitly enabled.
      enabled: false,
      source: 'cat-cafe',
    },
    {
      // F207 Phase B0: finance facts get a dedicated read-only data plane.
      name: 'cat-cafe-finance',
      command: 'node',
      args: [resolve(binaryRoot, 'packages/mcp-server/dist/finance.js')],
      // Optional module: materialized but dark until explicitly enabled.
      enabled: false,
      source: 'cat-cafe',
    },
  ];
}

export function toCapabilityEntry(server: McpServerDescriptor): CapabilityEntry {
  const entry: CapabilityEntry = {
    id: server.name,
    type: 'mcp',
    enabled: server.enabled,
    source: server.source,
    mcpServer: {
      command: server.command,
      args: server.args,
    },
  };
  if (server.transport) entry.mcpServer!.transport = server.transport;
  if (server.resolver) entry.mcpServer!.resolver = server.resolver;
  if (server.url) entry.mcpServer!.url = server.url;
  if (server.headers) entry.mcpServer!.headers = server.headers;
  if (server.env) entry.mcpServer!.env = server.env;
  if (server.workingDir) entry.mcpServer!.workingDir = server.workingDir;
  return entry;
}

type LegacyCatCafeSeed = {
  enabled: boolean;
  overrides?: CapabilityEntry['overrides'];
  env?: Record<string, string>;
  workingDir?: string;
};

function buildSplitCapabilityEntries(projectRoot: string, legacySeed?: LegacyCatCafeSeed): CapabilityEntry[] {
  const descriptors = buildCatCafeSplitMcpDescriptors(projectRoot);
  const entries = descriptors.map((descriptor) => {
    const entry = toCapabilityEntry(descriptor);
    if (legacySeed) {
      // Legacy migration only: the all-in-one `cat-cafe` server really did
      // expose these tools, so its enabled state is the user's existing intent
      // for ALL splits (including optional modules). Fresh bootstrap has no
      // seed and therefore keeps optional modules dark.
      entry.enabled = legacySeed.enabled;
      entry.globalEnabled = legacySeed.enabled;
      if (legacySeed.overrides) {
        const blocked = legacySeed.overrides.filter((o) => !o.enabled).map((o) => o.catId);
        if (blocked.length > 0) entry.blockedCats = blocked;
      }
      if (legacySeed.env) {
        entry.mcpServer!.env = { ...legacySeed.env };
      }
      if (legacySeed.workingDir) {
        entry.mcpServer!.workingDir = legacySeed.workingDir;
      }
    }
    return entry;
  });
  return entries;
}

export function migrateLegacyCatCafeCapability(
  config: CapabilitiesConfig,
  opts?: { catCafeRepoRoot?: string; projectRoot?: string },
): { migrated: boolean; config: CapabilitiesConfig } {
  // `projectRoot` is workspace, NOT binary root. Use resolveBinaryRoot for the
  // binary path (codex review on PR #1396 R3). The opts.projectRoot field is
  // accepted for backward-compatible callers but ignored for path resolution.
  const splitSet = new Set<string>(CAT_CAFE_SPLIT_SERVER_IDS);

  // Cloud round 4 P2 (PR #1605): hasSplit must filter by source.
  // External MCP servers reusing split ids (cat-cafe-collab/memory/signals/limb/finance)
  // are ID collisions, not "already split" — we should not skip migration on
  // their account.
  const hasManagedSplit = config.capabilities.some(
    (cap) => cap.type === 'mcp' && cap.source === 'cat-cafe' && splitSet.has(cap.id),
  );
  if (hasManagedSplit) return { migrated: false, config };

  const legacyCatCafe = config.capabilities.find(
    (cap) => cap.type === 'mcp' && cap.source === 'cat-cafe' && cap.id === 'cat-cafe',
  );
  if (!legacyCatCafe) return { migrated: false, config };

  // Collision guard: if any planned managed split id is already taken by a
  // non-managed entry, bail out. Adding duplicate ids would corrupt
  // capabilities.json (cloud round 3 P2 + round 4 logic).
  const existingIds = new Set(config.capabilities.filter((cap) => cap.type === 'mcp').map((cap) => cap.id));
  const wouldCollide = CAT_CAFE_SPLIT_SERVER_IDS.some((id) => existingIds.has(id));
  if (wouldCollide) return { migrated: false, config };

  const binaryRoot = resolveBinaryRoot(opts?.catCafeRepoRoot);
  const nextCapabilities = config.capabilities.filter((cap) => cap.id !== 'cat-cafe');
  const legacySeed: LegacyCatCafeSeed = { enabled: legacyCatCafe.globalEnabled ?? legacyCatCafe.enabled };
  if (legacyCatCafe.overrides) legacySeed.overrides = legacyCatCafe.overrides;
  if (legacyCatCafe.mcpServer?.env) legacySeed.env = legacyCatCafe.mcpServer.env;
  if (legacyCatCafe.mcpServer?.workingDir) legacySeed.workingDir = legacyCatCafe.mcpServer.workingDir;
  const splitEntries = buildSplitCapabilityEntries(binaryRoot, legacySeed);
  for (const splitEntry of splitEntries) {
    nextCapabilities.unshift(splitEntry);
  }
  return {
    migrated: true,
    config: {
      ...config,
      capabilities: nextCapabilities,
    },
  };
}

export function migrateResolverBackedCapabilities(config: CapabilitiesConfig): {
  migrated: boolean;
  config: CapabilitiesConfig;
} {
  let migrated = false;
  const capabilities = config.capabilities.map((cap) => {
    if (cap.type !== 'mcp' || cap.id !== 'pencil') return cap;

    const current = cap.mcpServer;
    const nextServer = {
      ...(current ?? {}),
      resolver: 'pencil',
      command: '',
      args: [],
    };

    const changed =
      current?.resolver !== 'pencil' ||
      current?.command !== '' ||
      (current?.args?.length ?? 0) > 0 ||
      current === undefined;

    if (!changed) return cap;
    migrated = true;
    return { ...cap, mcpServer: nextServer };
  });

  if (!migrated) return { migrated: false, config };
  return { migrated: true, config: { ...config, capabilities } };
}

/**
 * F193 Phase C: Replace legacy F145 `ensureCatCafeMainServer` semantics.
 *
 * **Old (F145 Phase C)**: when split servers exist but main `cat-cafe` doesn't
 * → re-add main (because limb tools were piggybacked on the all-in-one server).
 *
 * **New (F193 Phase C, 2026-05-08 + F207 Phase B0)**: split-only direction.
 *   1. If all-in-one `cat-cafe` entry exists → REMOVE it once supplemental splits are available
 *   2. If core splits exist but supplemental splits are missing → ADD them
 *      (limb for F193, finance for F207)
 *
 * Splits without main is the new canonical state.
 *
 * Existing call sites (capabilities.ts / capabilities-mcp-write.ts / orchestrate())
 * still call this function under its old name — Phase D follow-up may rename.
 * For Phase C, behavior change is what matters.
 */
export function ensureCatCafeMainServer(
  config: CapabilitiesConfig,
  opts?: { catCafeRepoRoot?: string; projectRoot?: string },
): { migrated: boolean; config: CapabilitiesConfig } {
  const splitSet = new Set<string>(CAT_CAFE_SPLIT_SERVER_IDS);

  // Cloud round 2 P2 (PR #1605): match by `source === 'cat-cafe'` AND id —
  // an external MCP server that happens to reuse split IDs (cat-cafe-collab
  // etc.) must NOT trigger this managed-cafe migration path. Without this
  // filter, an ID-collision could silently remove a managed `cat-cafe` entry
  // even though the project has no real split servers.
  const isManagedSplit = (cap: CapabilityEntry): boolean =>
    cap.type === 'mcp' && cap.source === 'cat-cafe' && splitSet.has(cap.id);
  const isManagedMain = (cap: CapabilityEntry): boolean =>
    cap.type === 'mcp' && cap.source === 'cat-cafe' && cap.id === 'cat-cafe';

  // Cloud round 1 P2 (PR #1605): require the full canonical 3-split set
  // (collab + memory + signals) before any migration. Limb and finance are
  // supplemental splits we may add; the other three are the fundamental tool surface. Migrating
  // a partial config (e.g. `cat-cafe + cat-cafe-collab` only) would silently
  // remove the only source of memory/signal tools — a data-plane regression.
  const splitIds = new Set(config.capabilities.filter(isManagedSplit).map((cap) => cap.id));
  const hasFullSplitSet =
    splitIds.has('cat-cafe-collab') && splitIds.has('cat-cafe-memory') && splitIds.has('cat-cafe-signals');
  if (!hasFullSplitSet) return { migrated: false, config };

  // Compute supplemental split availability before mutating anything.
  // F193 PCFU AC-PCFU-1: detect external entries whose binary IS the repo's
  // own split entrypoint. Suffix match on `packages/mcp-server/dist/{entrypoint}`
  // is specific enough to avoid false positives (server id must also match)
  // and handles binaryRoot/CAT_CAFE_RUNTIME_ROOT drift gracefully — the user
  // might have absolute-pathed a prior worktree but the trailing structure
  // remains identical because we ship the binary there.
  //
  // Cloud codex review #1883 P1 fix (2026-05-24): also require `enabled: true`.
  // The R4 P1 fail-safe philosophy is "don't remove legacy unless the split is
  // ACTUALLY available". A disabled external split won't expose tools via
  // `resolveServersForCat`, so it doesn't satisfy the availability condition.
  //
  // Cloud codex review #1883 P2 fix (2026-05-24): normalize backslash to
  // forward slash before suffix match. Windows `resolve(...)` yields
  // backslash-separated paths; without normalization the suffix check fails
  // silently on Windows installs that use same-repo external split shapes.
  const isSameRepoExternalSplit = (cap: CapabilityEntry, id: string, entrypoint: string): boolean => {
    if (cap.type !== 'mcp' || cap.id !== id || cap.source !== 'external') return false;
    if ((cap.globalEnabled ?? true) !== true) return false;
    const arg0 = cap.mcpServer?.args?.[0];
    if (typeof arg0 !== 'string') return false;
    const posixArg = arg0.replace(/\\/g, '/');
    return posixArg.endsWith(`packages/mcp-server/dist/${entrypoint}`);
  };
  const supplementalAvailability = CAT_CAFE_SUPPLEMENTAL_SPLIT_SERVERS.map(({ id, entrypoint }) => {
    const hasManaged = config.capabilities.some((cap) => isManagedSplit(cap) && cap.id === id);
    const hasAnyId = config.capabilities.some((cap) => cap.type === 'mcp' && cap.id === id);
    const canAddManaged = !hasAnyId;
    const hasSameRepoExternal = config.capabilities.some((cap) => isSameRepoExternalSplit(cap, id, entrypoint));
    return {
      id,
      hasAnyId,
      willHaveManaged: hasManaged || canAddManaged || hasSameRepoExternal,
    };
  });

  // Capture legacy managed `cat-cafe` settings BEFORE any decision.
  // Supplemental tools were piggybacked on the all-in-one `cat-cafe` server
  // (via registerFullToolset), so the legacy entry's enabled/overrides/env
  // represent user intent for these split tools (cloud round 1 P1: prevent
  // silent re-enable when user had cat-cafe disabled).
  const legacyMain = config.capabilities.find(isManagedMain);

  // Cloud round 4 P1 (PR #1605): only remove legacy `cat-cafe` if managed
  // supplemental splits will be available afterwards. Otherwise the user loses
  // that tool surface entirely (legacy `cat-cafe` was the only managed server
  // hosting it via registerFullToolset). Foreign external entries sharing the
  // id are NOT a valid replacement.
  const canProvideAllSupplementalSplits = supplementalAvailability.every((split) => split.willHaveManaged);
  const shouldRemoveLegacyMain = legacyMain !== undefined && canProvideAllSupplementalSplits;

  // If we can't safely complete migration (legacy main exists, but managed
  // supplemental splits can't be added because of ID collision), bail out
  // entirely to preserve the existing tool surface.
  if (legacyMain !== undefined && !shouldRemoveLegacyMain) {
    return { migrated: false, config };
  }

  let migrated = false;
  let capabilities = [...config.capabilities];

  // Step 1: remove legacy all-in-one managed `cat-cafe` if present (and only
  // if supplemental splits will be available, per R4 P1 above).
  if (shouldRemoveLegacyMain) {
    capabilities = capabilities.filter((cap) => !isManagedMain(cap));
    migrated = true;
  }

  // Step 2: ensure managed supplemental splits exist alongside core splits.
  //
  // Cloud round 3 P2 (PR #1605): the existence check uses id alone. If ANY
  // entry (managed OR external) already claims an id, we must NOT add another.
  // Capability IDs must be unique in `capabilities.json`;
  // downstream resolvers (CLI config writers, probe routes) key by id alone
  // and would resolve to whichever comes first, hiding the duplicate.
  const binaryRoot = resolveBinaryRoot(opts?.catCafeRepoRoot);
  const descriptors = buildCatCafeSplitMcpDescriptors(binaryRoot);
  for (const split of supplementalAvailability) {
    if (split.hasAnyId) continue;
    const descriptor = descriptors.find((d) => d.name === split.id);
    if (descriptor) {
      const splitEntry = toCapabilityEntry(descriptor);
      // P1 inheritance precedence:
      //   1. legacy managed `cat-cafe` (if exists) — it hosted these tools, so
      //      its enabled/overrides/env represent user intent for the split
      //   2. first existing managed split (fallback for fresh 3-split install
      //      with no legacy main to inherit from)
      const inheritFrom = legacyMain ?? capabilities.find(isManagedSplit);
      if (inheritFrom) {
        const inheritedEnabled = inheritFrom.globalEnabled ?? inheritFrom.enabled;
        splitEntry.enabled = inheritedEnabled;
        splitEntry.globalEnabled = inheritedEnabled;
        if (inheritFrom.overrides) {
          const blocked = inheritFrom.overrides.filter((o) => !o.enabled).map((o) => o.catId);
          if (blocked.length > 0) splitEntry.blockedCats = blocked;
        }
        if (inheritFrom.mcpServer?.env) splitEntry.mcpServer!.env = { ...inheritFrom.mcpServer.env };
        if (inheritFrom.mcpServer?.workingDir) splitEntry.mcpServer!.workingDir = inheritFrom.mcpServer.workingDir;
      }
      // Insert near other managed splits (keep config readable)
      const lastSplitIdx = (() => {
        let lastIdx = -1;
        for (let i = 0; i < capabilities.length; i++) {
          const cap = capabilities[i];
          if (cap && isManagedSplit(cap)) lastIdx = i;
        }
        return lastIdx;
      })();
      if (lastSplitIdx >= 0) {
        capabilities.splice(lastSplitIdx + 1, 0, splitEntry);
      } else {
        capabilities.push(splitEntry);
      }
      migrated = true;
    }
  }

  return migrated ? { migrated: true, config: { ...config, capabilities } } : { migrated: false, config };
}

/**
 * Rewrite managed Clowder AI MCP command paths to a stable repo root.
 * This prevents global provider configs from pinning deleted feature worktrees.
 */
export function realignManagedCatCafeServerPaths(
  config: CapabilitiesConfig,
  opts?: { catCafeRepoRoot?: string; projectRoot?: string },
): { migrated: boolean; config: CapabilitiesConfig } {
  // Realign rewrites managed MCP paths to a stable binary root. We only act
  // when the caller has an explicit signal (catCafeRepoRoot opt OR runtime
  // env), because falling back to process.cwd() here could clobber valid
  // paths every time the API process moves cwd. `opts.projectRoot` is the
  // workspace path and is NOT a substitute for binary root (codex PR #1396 R3).
  if (!opts?.catCafeRepoRoot && !process.env.CAT_CAFE_RUNTIME_ROOT) {
    return { migrated: false, config };
  }
  const binaryRoot = resolveBinaryRoot(opts?.catCafeRepoRoot);

  const desiredById = new Map<string, McpServerDescriptor>([
    ['cat-cafe', buildCatCafeMcpDescriptor(binaryRoot)],
    ...buildCatCafeSplitMcpDescriptors(binaryRoot).map((descriptor) => [descriptor.name, descriptor] as const),
  ]);

  let migrated = false;
  const capabilities = config.capabilities.map((cap) => {
    if (cap.type !== 'mcp' || cap.source !== 'cat-cafe' || !cap.mcpServer) return cap;
    const desired = desiredById.get(cap.id);
    if (!desired) return cap;

    const currentCommand = cap.mcpServer.command ?? '';
    const currentArgs = cap.mcpServer.args ?? [];
    const sameCommand = currentCommand === desired.command;
    const sameArgs =
      currentArgs.length === desired.args.length && currentArgs.every((arg, idx) => arg === desired.args[idx]);
    if (sameCommand && sameArgs) return cap;

    migrated = true;
    return {
      ...cap,
      mcpServer: {
        ...cap.mcpServer,
        command: desired.command,
        args: [...desired.args],
      },
    };
  });

  if (!migrated) return { migrated: false, config };
  return { migrated: true, config: { ...config, capabilities } };
}

// ────────── Bootstrap: Create initial capabilities.json ──────────

/**
 * Bootstrap capabilities.json from discovery.
 * Called once on first run (when capabilities.json doesn't exist).
 */
export async function bootstrapCapabilities(
  projectRoot: string,
  discoveryPaths: DiscoveryPaths,
  opts?: { catCafeRepoRoot?: string; homeDir?: string },
): Promise<CapabilitiesConfig> {
  // `projectRoot` is the workspace project root (where capabilities.json gets
  // written). It is NOT the binary root — those are conceptually different
  // since codex peer review on PR #1396 R3. Binary path resolution chain:
  //   1. opts.catCafeRepoRoot (explicit caller intent — e.g. multi-project)
  //   2. CAT_CAFE_RUNTIME_ROOT env (runtime startup explicit)
  //   3. process.cwd() (API process's location — == binary root by default)
  const catCafeRepoRoot = resolveBinaryRoot(opts?.catCafeRepoRoot);
  const catCafeServers = buildCatCafeSplitMcpDescriptors(catCafeRepoRoot);
  const externals = opts?.homeDir
    ? (await discoverProjectAndUserMcpServers(discoveryPaths, opts.homeDir)).values()
    : await discoverExternalMcpServersTagged(discoveryPaths);

  const capabilities: CapabilityEntry[] = [];

  // F193/F207 split-only direction — only split servers
  // (collab/memory/signals/limb/finance), no all-in-one. The legacy `cat-cafe` server
  // (registerFullToolset) remains in code for backward compat / tests but is
  // not generated for fresh installs.
  for (const entry of buildSplitCapabilityEntries(catCafeRepoRoot)) {
    capabilities.push(entry);
  }

  // Add discovered external MCP servers
  const splitNames = new Set(catCafeServers.map((s) => s.name));
  for (const tagged of externals) {
    const ext = tagged.server;
    // Skip built-in server names if already discovered from existing config
    if (ext.name === 'cat-cafe' || splitNames.has(ext.name)) continue;
    // Preserve discovery provenance through bootstrap: without it, the first
    // start broadcasts every CLI-discovered server to every carrier.
    capabilities.push(discoveredMcpEntry(tagged));
  }

  const config: CapabilitiesConfig = {
    version: 2,
    ...(opts?.homeDir ? { discoveryVersion: MCP_DISCOVERY_VERSION } : {}),
    capabilities,
  };
  const resolverMigrated = migrateResolverBackedCapabilities(config);
  // Fill globalEnabled for fresh entries (matches readCapabilitiesConfig in-memory migration)
  for (const cap of resolverMigrated.config.capabilities) {
    if (cap.globalEnabled === undefined && cap.enabled !== undefined) {
      cap.globalEnabled = cap.enabled;
    }
  }
  await writeCapabilitiesConfig(projectRoot, resolverMigrated.config);
  return resolverMigrated.config;
}

/**
 * #1049: Ensure all managed Clowder AI split MCP servers exist in capabilities.json.
 *
 * Catches the gap where capabilities.json exists but managed MCPs are partially
 * or entirely missing (e.g., manual deletion, corrupt bootstrap, or migration
 * from an older version that didn't create all splits).
 *
 * Unlike `migrateLegacyCatCafeCapability` (requires legacy `cat-cafe` entry) or
 * `ensureCatCafeMainServer` (requires core 3 splits to already exist), this
 * function unconditionally ensures all 6 managed split servers are present.
 *
 * F286/F333: presence is not the same as being switched on. Missing CORE
 * splits inherit enabled/blockedCats from the first existing managed split or
 * the legacy main (maintaining user intent). Missing OPTIONAL module splits are
 * always added disabled — a fresh or partially healed config must not gain
 * signals/limb/audio/finance schemas just because `cat-cafe-collab` is enabled.
 * Existing optional entries keep whatever explicit switch the user set.
 */
export function ensureCoreManagedMcps(
  config: CapabilitiesConfig,
  opts?: { catCafeRepoRoot?: string },
): { migrated: boolean; config: CapabilitiesConfig } {
  const binaryRoot = resolveBinaryRoot(opts?.catCafeRepoRoot);
  const descriptors = buildCatCafeSplitMcpDescriptors(binaryRoot);

  // #1049 partial-legacy: detect legacy `cat-cafe` entry with `overrides`.
  // When migrateLegacyCatCafeCapability bails (because hasManagedSplit=true),
  // legacy `cat-cafe` with overrides coexists with partial managed splits.
  // ensureCatCafeMainServer (step 3) will remove the legacy entry later —
  // we must propagate its overrides→blockedCats to splits HERE to preserve them.
  const legacyMain = config.capabilities.find(
    (cap) => cap.type === 'mcp' && cap.source === 'cat-cafe' && cap.id === 'cat-cafe',
  );
  const legacyBlockedCats = legacyMain?.overrides
    ? legacyMain.overrides.filter((o) => !o.enabled).map((o) => o.catId)
    : [];

  // Check which managed splits already exist (by source + id).
  // Exclude plugin MCPs (source='cat-cafe' + pluginId) — they are user-installed
  // extensions, not built-in splits (codex upstream review P2).
  const isBuiltinManaged = (cap: CapabilityEntry): boolean =>
    cap.type === 'mcp' && cap.source === 'cat-cafe' && !cap.pluginId;
  const existingManagedIds = new Set(config.capabilities.filter(isBuiltinManaged).map((cap) => cap.id));

  // Find missing managed splits
  const missingDescriptors = descriptors.filter((d) => !existingManagedIds.has(d.name));

  // Nothing to add AND no legacy overrides to propagate → no-op
  if (missingDescriptors.length === 0 && legacyBlockedCats.length === 0) {
    return { migrated: false, config };
  }

  // Collision guard: skip any managed split whose id is already taken by
  // a non-managed entry (same logic as migrateLegacyCatCafeCapability).
  const allMcpIds = new Set(config.capabilities.filter((cap) => cap.type === 'mcp').map((cap) => cap.id));
  const safeToAdd = missingDescriptors.filter((d) => !allMcpIds.has(d.name));

  // #1049 upstream P2: all-or-nothing when legacy is active.
  // If legacy main exists and some splits are collision-blocked by non-managed
  // MCPs, adding only the non-colliding splits would create duplicate tool
  // exposure: legacy registerFullToolset + partial split servers.
  // ensureCatCafeMainServer (step 3) can't remove legacy without the full set.
  // Clear the add set; legacy overrides propagation below still runs if needed.
  if (legacyMain && missingDescriptors.length > 0 && safeToAdd.length < missingDescriptors.length) {
    safeToAdd.splice(0);
  }

  // No splits to add AND no legacy overrides to propagate → no-op
  if (safeToAdd.length === 0 && legacyBlockedCats.length === 0) {
    return { migrated: false, config };
  }

  let migrated = false;
  const capabilities = [...config.capabilities];

  // P1 inheritance priority (matches ensureCatCafeMainServer line 1149):
  //   1. Legacy main (if exists) — it hosted these split tools, so its
  //      enabled/env/workingDir represent user intent for the split surface
  //   2. First existing managed split (fallback for installs with no legacy main)
  // Note: legacy `cat-cafe` has `overrides` not `blockedCats` — that conversion
  // is handled separately via legacyBlockedCats below.
  const inheritFrom = legacyMain ?? capabilities.find((cap) => isBuiltinManaged(cap) && cap.id !== 'cat-cafe');

  for (const descriptor of safeToAdd) {
    const entry = toCapabilityEntry(descriptor);
    if (inheritFrom) {
      const inheritedEnabled = inheritFrom.globalEnabled ?? inheritFrom.enabled ?? true;
      entry.enabled = inheritedEnabled;
      entry.globalEnabled = inheritedEnabled;
      if (inheritFrom.blockedCats && inheritFrom.blockedCats.length > 0) {
        entry.blockedCats = [...inheritFrom.blockedCats];
      }
      if (inheritFrom.mcpServer?.env) {
        entry.mcpServer!.env = { ...inheritFrom.mcpServer.env };
      }
      if (inheritFrom.mcpServer?.workingDir) {
        entry.mcpServer!.workingDir = inheritFrom.mcpServer.workingDir;
      }
    }

    // Optional domain modules never inherit an enabled state from another
    // managed split: they require an explicit owner/module switch. The legacy
    // all-in-one server is different — it really did expose these tools, so its
    // effective switch is inherited above to avoid silently removing them
    // during a partial migration.
    if (isOptionalModuleSplitId(descriptor.name) && legacyMain === undefined) {
      entry.enabled = false;
      entry.globalEnabled = false;
    }

    // Legacy overrides→blockedCats take precedence over inherited blockedCats
    if (legacyBlockedCats.length > 0) {
      entry.blockedCats = [...legacyBlockedCats];
    }

    // Insert near other managed splits for readability
    const lastManagedIdx = (() => {
      let lastIdx = -1;
      for (let i = 0; i < capabilities.length; i++) {
        const cap = capabilities[i];
        if (cap && cap.type === 'mcp' && cap.source === 'cat-cafe') lastIdx = i;
      }
      return lastIdx;
    })();

    if (lastManagedIdx >= 0) {
      capabilities.splice(lastManagedIdx + 1, 0, entry);
    } else {
      // No managed MCPs at all — prepend (managed MCPs conventionally come first)
      capabilities.unshift(entry);
    }
    migrated = true;
  }

  // Propagate legacy overrides→blockedCats to existing managed splits.
  // Union with any existing blockedCats so pre-existing per-cat restrictions
  // are preserved AND legacy-blocked cats are not silently unblocked when
  // ensureCatCafeMainServer removes the legacy entry.
  if (legacyBlockedCats.length > 0) {
    for (let i = 0; i < capabilities.length; i++) {
      const cap = capabilities[i]!;
      if (isBuiltinManaged(cap) && cap.id !== 'cat-cafe') {
        const existing = cap.blockedCats ?? [];
        const merged = [...new Set([...existing, ...legacyBlockedCats])];
        if (merged.length !== existing.length) {
          capabilities[i] = { ...cap, blockedCats: merged };
          migrated = true;
        }
      }
    }
  }

  if (!migrated) {
    return { migrated: false, config };
  }

  return { migrated: true, config: { ...config, capabilities } };
}

/**
 * F193 Phase C: shared migration chain for any code path that mutates
 * capabilities.json or generates CLI configs from it.
 *
 * Codex round 7 P1 (PR #1605): the GET /api/capabilities path already ran
 * the full chain, but `capabilities-mcp-write.ts` (MCP install/delete) and
 * `PATCH /api/capabilities` (toggle) skipped `migrateLegacyCatCafeCapability`
 * + `migrateResolverBackedCapabilities`. Result: a legacy-only `cat-cafe`
 * config staying legacy-only after install/delete/toggle, even though
 * Phase C semantics require split-only canonical state.
 *
 * Single source of truth: every config read → full chain → write/CLI-gen.
 * Order matters:
 *   1. migrateLegacyCatCafeCapability — legacy 1-server → 5 split servers
 *   1.5 ensureCoreManagedMcps — restore any missing managed splits (#1049)
 *       (AFTER legacy migration so overrides→blockedCats conversion happens first;
 *        codex review on PR #13: step 0 placement skipped overrides inheritance)
 *   2. migrateResolverBackedCapabilities — pencil resolver-backed paths
 *   3. ensureCatCafeMainServer — split topology (remove legacy, add supplemental splits)
 *   4. realignManagedCatCafeServerPaths — stable binary path realignment
 */
export function healCatCafeMcpTopology(
  config: CapabilitiesConfig,
  opts?: { catCafeRepoRoot?: string; projectRoot?: string },
): { migrated: boolean; config: CapabilitiesConfig } {
  const retired = retireGithubMcpCapabilities(config);
  const a = migrateLegacyCatCafeCapability(retired.config, opts);
  // #1049: ensure managed splits AFTER legacy migration (codex review PR #13 P1).
  // Legacy migration converts overrides→blockedCats; running ensureCoreManagedMcps
  // first would skip that conversion, silently re-enabling blocked cats.
  const z = ensureCoreManagedMcps(a.config, opts);
  const b = migrateResolverBackedCapabilities(z.config);
  const c = ensureCatCafeMainServer(b.config, opts);
  const d = realignManagedCatCafeServerPaths(c.config, opts);
  return {
    migrated: retired.migrated || a.migrated || z.migrated || b.migrated || c.migrated || d.migrated,
    config: d.config,
  };
}

// ────────── Orchestrate: Generate CLI configs from capabilities.json ──────────

/**
 * Provider → persistent config file path mapping.
 *
 * Only providers that read persistent on-disk config files at startup
 * (no invoke-time MCP override CLI flag) are listed here.
 * Claude, Codex, Kimi, OpenCode all do invoke-time injection and are excluded.
 */
export interface CliConfigPaths {
  google: string; // e.g. <projectRoot>/.gemini/settings.json
  antigravity?: string; // e.g. ~/.gemini/antigravity/mcp_config.json
}

/** Providers that support streamableHttp transport (URL-based MCP). */
const STREAMABLE_HTTP_PROVIDERS = new Set(['anthropic', 'openai', 'kimi', 'opencode']);

interface ResolveServersForCatOptions {
  /** global = globalEnabled is the master switch; project = blockedCats is the project access source. */
  accessScope?: 'global' | 'project';
}

/**
 * Determine whether an MCP capability is enabled for a specific cat.
 * Single source of truth for per-cat MCP access resolution (invoke-time).
 *
 * - `globalEnabled` = master switch (off → all cats disabled)
 * - `enabled` = legacy field; used as fallback when `globalEnabled` is absent
 *   (invoke-time paths read raw JSON, bypassing readCapabilitiesConfig migration)
 * - `blockedCats` = per-cat blacklist (cat in list → disabled)
 */
export function isMcpEnabledForCat(
  cap: CapabilityEntry,
  catId: string,
  options: ResolveServersForCatOptions = {},
): boolean {
  if (options.accessScope === 'project' && Array.isArray(cap.blockedCats)) {
    return !cap.blockedCats.includes(catId);
  }
  if (!(cap.globalEnabled ?? cap.enabled ?? true)) return false;
  return !cap.blockedCats?.includes(catId);
}

/**
 * Resolve effective MCP servers for a specific cat from a single config.
 *
 * F249: The caller always passes the PROJECT's capabilities.json (not global).
 * Project config is the sole truth for what MCP servers are available in that context.
 * If project config differs from global, that's drift — handled by sync engine, not here.
 *
 * - blockedCats filtering: catId in blockedCats → skip
 * - mcpServerOverride > mcpServer: project override takes full priority
 * - globalEnabled / per-cat overrides: used for global-context board display
 */
export function resolveServersForCat(
  config: CapabilitiesConfig,
  catId: string,
  options: ResolveServersForCatOptions = {},
): McpServerDescriptor[] {
  const entry = catRegistry.tryGet(catId);
  const provider = entry?.config.clientId;

  const result: McpServerDescriptor[] = [];
  /** Track cap.id → encoded name for collision detection. */
  const nameOrigin = new Map<string, string>();

  for (const storedCapability of invocationPluginMcpConfig(config, catId, (cap) =>
    isMcpEnabledForCat(cap, catId, options),
  ).capabilities) {
    const enabledFromConfig = isMcpEnabledForCat(storedCapability, catId, options);
    const { capability: cap, available: localActivationAvailable } = projectInvocationPluginMcp(
      storedCapability,
      enabledFromConfig,
    );
    if (cap.type !== 'mcp') continue;
    if (isRetiredGithubMcpCapability(cap)) continue;

    // Priority: project mcpServerOverride (explicit per-project replacement) >
    // per-source variant > base mcpServer.
    const variant = resolveDiscoveredVariant(storedCapability, provider);
    const mcpServer = cap.mcpServerOverride ?? variant?.mcpServer ?? cap.mcpServer;
    if (!mcpServer) continue;

    // Per-cat access: single source of truth via isMcpEnabledForCat

    const transportSupported =
      mcpServer.transport === 'streamableHttp'
        ? provider !== undefined &&
          (STREAMABLE_HTTP_PROVIDERS.has(provider) || entry?.config.agyProfile?.carrier === 'native') &&
          !!mcpServer.url?.trim()
        : hasUsableTransport(mcpServer);
    // F286/F333 source isolation: a server discovered from another CLI's config
    // stays bound to that carrier unless the capability explicitly opts in.
    const carrierAllowed = isExternalMcpServerAllowedForCarrier(storedCapability, provider);
    // A source variant carries the switch its own CLI config declared; the
    // base switch still acts as a master off for every carrier.
    const sourceSwitch = variant?.enabled ?? true;
    const enabled =
      enabledFromConfig && sourceSwitch && transportSupported && localActivationAvailable && carrierAllowed;

    // MCP server names must not contain colons — Codex uses `mcp:<name>/<tool>`
    // convention, so colons in the name break tool resolution. Plugin capability
    // IDs use `plugin:pluginId:resourceName`; replace `:` with `__` (double
    // underscore) for the external-facing server name.
    const name = cap.id.replace(/:/g, '__');

    // Collision guard: reject if a different cap.id already mapped to the same
    // encoded name (e.g. `plugin:a:b__c` vs `plugin:a:b:c`).
    const priorCapId = nameOrigin.get(name);
    if (priorCapId !== undefined && priorCapId !== cap.id) {
      console.warn(
        `[resolveServersForCat] MCP name collision: "${cap.id}" and "${priorCapId}" ` +
          `both encode to "${name}". Skipping duplicate.`,
      );
      continue;
    }
    nameOrigin.set(name, cap.id);

    const desc: McpServerDescriptor = {
      name,
      capabilityId: cap.id,
      command: mcpServer.command,
      args: mcpServer.args ?? [],
      enabled,
      // Plugin MCPs are stored as source=cat-cafe + pluginId so capability
      // governance can distinguish them from user-owned externals. Runtime
      // descriptors must expose their actual ownership so writers neither
      // grant built-in-only privileges nor miss plugin name migrations.
      source: cap.pluginId ? 'plugin' : cap.source,
    };
    if (mcpServer.transport) desc.transport = mcpServer.transport;
    if (mcpServer.resolver) desc.resolver = mcpServer.resolver;
    if (mcpServer.url) desc.url = mcpServer.url;
    if (mcpServer.headers) desc.headers = mcpServer.headers;
    if (mcpServer.env) desc.env = mcpServer.env;
    if (mcpServer.workingDir) desc.workingDir = mcpServer.workingDir;
    result.push(desc);
  }

  return result;
}

/**
 * Group cats by provider, collecting the union of servers each provider needs.
 * A server is included for a provider if ANY cat of that provider has it enabled.
 */
function collectServersPerProvider(config: CapabilitiesConfig): Record<string, McpServerDescriptor[]> {
  const providerServers: Record<string, Map<string, McpServerDescriptor>> = {};

  for (const catId of catRegistry.getAllIds()) {
    const entry = catRegistry.tryGet(catId as string);
    if (!entry) continue;
    const provider = entry.config.clientId;

    if (!providerServers[provider]) {
      providerServers[provider] = new Map();
    }

    const servers = resolveServersForCat(config, catId as string, { accessScope: 'project' });
    for (const s of servers) {
      // If any cat of this provider has it enabled, it's enabled for the provider
      const existing = providerServers[provider].get(s.name);
      if (!existing || (s.enabled && !existing.enabled)) {
        providerServers[provider].set(s.name, s);
      }
    }
  }

  const result: Record<string, McpServerDescriptor[]> = {};
  for (const [provider, serverMap] of Object.entries(providerServers)) {
    result[provider] = Array.from(serverMap.values());
  }
  return result;
}

export async function resolveMachineSpecificServers(
  perProvider: Record<string, McpServerDescriptor[]>,
  options: {
    projectRoot?: string;
    env?: NodeJS.ProcessEnv;
    resolvePencilCommandFn?: PencilCommandResolver;
  } = {},
): Promise<void> {
  const resolvedState: ResolvedMcpState = {};
  const resolvePencil = options.resolvePencilCommandFn ?? resolvePencilCommand;
  const needsPencilResolution = Object.values(perProvider).some((servers) =>
    servers.some((server) => server.name === 'pencil' || server.resolver === 'pencil'),
  );
  const pencilResolved = needsPencilResolution ? await resolvePencil({ env: options.env }) : null;

  for (const servers of Object.values(perProvider)) {
    for (const server of servers) {
      if (server.name !== 'pencil' && server.resolver !== 'pencil') continue;

      if (!pencilResolved) {
        server.command = '';
        server.args = [];
        server.enabled = false;
        server.resolver = 'pencil';
        resolvedState[server.name] = { resolver: 'pencil', status: 'unresolved' };
        continue;
      }

      server.command = pencilResolved.command;
      server.args = pencilResolved.args;
      server.resolver = 'pencil';
      resolvedState[server.name] = {
        resolver: 'pencil',
        status: 'resolved',
        command: pencilResolved.command,
        args: pencilResolved.args,
      };
    }
  }

  if (options.projectRoot) {
    await writeResolvedMcpState(options.projectRoot, resolvedState);
  }
}

/** Reconcile machine-local resolver state; every active carrier renders MCP at invocation time. */
export async function reconcileMcpRuntimeConfig(
  config: CapabilitiesConfig,
  _legacyPaths: CliConfigPaths,
  projectRoot: string,
): Promise<void> {
  const perProvider = collectServersPerProvider(config);
  await resolveMachineSpecificServers(perProvider, { projectRoot });

  // Best-effort: clean resolver-managed per-project overrides from ~/.claude.json (F145 Phase D).
  // Per-project mcpServers shadow .mcp.json (higher priority), causing silent MCP failures
  // when the binary path becomes outdated. Global mcpServers are left untouched.
  const resolverBacked = config.capabilities.filter((c) => c.type === 'mcp' && c.mcpServer?.resolver).map((c) => c.id);
  if (resolverBacked.length > 0) {
    try {
      const claudeConfigPath = resolve(homedir(), '.claude.json');
      const cleaned = await cleanStaleClaudeProjectOverrides(claudeConfigPath, projectRoot, resolverBacked);
      if (cleaned.length > 0) {
        console.warn(`[F145] Cleaned resolver-managed overrides from ~/.claude.json: ${cleaned.join(', ')}`);
      }
    } catch (err) {
      console.warn(`[F145] Failed to clean ~/.claude.json overrides (non-blocking): ${(err as Error).message}`);
    }
  }
}

/**
 * Full orchestration flow:
 * 1. Read or bootstrap capabilities.json
 * 2. Reconcile machine-local resolver state
 */
export async function orchestrate(
  projectRoot: string,
  discoveryPaths: DiscoveryPaths,
  cliConfigPaths: CliConfigPaths,
  opts?: { catCafeRepoRoot?: string },
): Promise<CapabilitiesConfig> {
  let config = await readCapabilitiesConfig(projectRoot);
  if (!config) {
    config = await bootstrapCapabilities(projectRoot, discoveryPaths, opts);
  } else {
    const rootOpts = opts?.catCafeRepoRoot ? { projectRoot, catCafeRepoRoot: opts.catCafeRepoRoot } : { projectRoot };
    const healed = healCatCafeMcpTopology(config, rootOpts);
    config = healed.config;
    if (healed.migrated) {
      await writeCapabilitiesConfig(projectRoot, config);
    }
  }
  await reconcileMcpRuntimeConfig(config, cliConfigPaths, projectRoot);

  return config;
}
