/**
 * F317 Phase 1 Slice 1: 窄 QoderAgentService（非路由）—— round-3 rework
 *
 * I-4 边界：typed 构造注入（catId / binary / model / I-11 profile + fs）；
 * 缺 workingDirectory fail closed。Round-3 review 修正（砚砚六组 P1）：
 *   P1① stderr 不内联进用户可见错误——脱敏/有界由共享 spawnCli 拥有（F212 AC-A9：
 *      暴露面同步 sanitize、humanized message、封顶尾窗）；本文件不再持有 stderr
 *   P1② abort 检查先于 recorder；prepared request 深度冻结（落档字节 = 出境字节）
 *   P1③ 复用 shared spawnCli（stdin EPIPE 守卫、CliTerminationController 有界终止、
 *      exit/close 等待、liveness 接线）+ CliRawArchive 落档；删除手写
 *      terminateBounded（非 unref 5s 计时器）与 250×20ms exit 轮询
 *   P1④ init.model 精确匹配（大小写敏感，auth-error 夹具实测小写 auto 漂移必须红）；
 *      argv 过 assertExplicitModelFlag（显式 -m provenance），done metadata 记录 provenance
 *   P1⑥ resume 二次审计（qoder-runtime-profile.auditQoderResumeSession）
 *   P1⑤ 见 qoder-runtime-profile.ts（swap 收尾失败如实返回）
 *
 * Round-4 修正（PR #24 review，砚砚 2×P1 + 1×P2）：
 *   P1-2 options.spawnCliOverride（F089 seam）优先于共享 spawnCli；
 *      CliSpawnOptions 接 rawArchivePath（timeout 诊断定位 raw archive）
 *   P1-3 resume 审计按 provider canonical slug 精确定位（见 qoder-runtime-profile.ts）
 *   P2-4 spawn 层异常不再从 iterable 逸出——统一转 qoder typed error 终态
 *
 * Round-5（F317 @token hotfix，2026-09-28）：出境 prompt 先过 `@句柄` 脱敏——
 *   qodercn 会把 stdin 里的 `@token` 当文件引用替换成仓库路径（`@opus` → 头像 1.38MB/腿；
 *   名册与路由示例被改写成路径）。脱敏形态与证据见 at-token-neutralization.ts；
 *   recorder 落档字节 = 出境字节（deliveredPrompt 三处同源）。
 */

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CatId } from '@cat-cafe/shared';
import { QODER_READONLY_MEMORY_TOOLS } from '../../../../../generated/fork-memory-tools.js';
import type { GhReadLease } from '../../../../../infrastructure/github/agent-github-read-types.js';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { formatCliNotFoundError, resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import {
  buildChildEnv,
  isCliError,
  isCliTimeout,
  isLivenessWarning,
  resolveVerdictGhGuardBin,
  spawnCli,
} from '../../../../../utils/cli-spawn.js';
import type { SpawnFn } from '../../../../../utils/cli-types.js';
import { isParseError } from '../../../../../utils/ndjson-parser.js';
import { CliRawArchive } from '../../session/CliRawArchive.js';
import type {
  AgentMessage,
  AgentService,
  AgentServiceOptions,
  PreparedProviderRequestV1,
  TokenUsage,
  ToolExecutionPolicy,
} from '../../types.js';
import { neutralizeAtTokensForFileExpansion } from './at-token-neutralization.js';
import { type RawArchiveSink, sanitizeRawEvent } from './codex-audit-hooks.js';
import { resolveProviderMcpConfigResolution } from './provider-mcp-config.js';
import {
  listQoderModels,
  type QoderCustomModelIdentity,
  type QoderModelListInput,
  resolveQoderCustomModelIdentity,
} from './qoder-custom-model-identity.js';
import {
  checkQoderProtocolVersion,
  extractQoderUsage,
  isQoderResultErrorEvent,
  type QoderBillingMetadata,
  qoderEventContainsTextToolProtocol,
  transformQoderEvent,
} from './qoder-ndjson-parser.js';
import {
  auditQoderProfile,
  auditQoderResumeSession,
  defaultQoderProfileFs,
  type QoderProfileFs,
} from './qoder-runtime-profile.js';
import {
  buildQoderMemorySeatbeltPolicy,
  buildQoderMemoryShimScript,
  buildSeatbeltPolicy,
  canonicalPath,
  isPathWithin,
  shellLiteral,
} from './qoderSandboxPolicy.js';

const log = createModuleLogger('qoder-agent-service');

const REQUIRED_PERMISSION_MODE = 'default';

/**
 * F317 L2 operator decision: expose the complete basic coding surface at once.
 * Deliberately excludes orchestration/generation surfaces (Agent, Cron, Task*,
 * Image*, Video*, Workflow, Skill): those are not "basic coding tools".
 */
export const QODER_BASIC_TOOLS = Object.freeze(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'] as const);

export const QODER_MEMORY_MCP_SERVER = 'cat-cafe-memory';

/**
 * Exact readonly surface ... (see generated artifact) — generated, never hand-edited.
 */
export { QODER_READONLY_MEMORY_TOOLS };

/**
 * `full` = the ordinary member surface (2026-12-12 operator decision: Qoder is
 * not a controlled member; it has the same Shell/file/Git/gh/family-MCP
 * authority as every other cat). `controlled` remains only as the explicit
 * read-only/legacy construction used by fixtures and policy tests; the
 * production factory never selects it.
 */
export type QoderToolAccess = 'controlled' | 'disabled' | 'full';

const QODER_MEMORY_TOOL_NAMES = Object.freeze(
  QODER_READONLY_MEMORY_TOOLS.map((name) => `mcp__${QODER_MEMORY_MCP_SERVER}__${name}`),
);

export type QoderInitExpectation = {
  readonly tools: readonly string[];
  readonly mcpServerNames: readonly string[];
  /**
   * `required` = `tools` is the minimum subset the CLI must expose (full mode:
   * the tool set is the CLI's own complete surface and may grow across
   * releases). `exact` = the reported set must equal `tools`.
   */
  readonly toolsMode?: 'exact' | 'required';
  /** Expected init permissionMode. Defaults to the governed `default` mode. */
  readonly permissionMode?: string;
  /**
   * Full mode: servers that MUST report `connected`. The family cat-cafe surface
   * is required; a configured external MCP being down is a capability miss, not
   * a permission downgrade, and must not block the whole member.
   */
  readonly requiredMcpServerNames?: readonly string[];
};

/** `--dangerously-skip-permissions` (same yolo semantics as the other CLI cats). */
const FULL_TOOL_ACCESS_PERMISSION_MODE = 'bypassPermissions';

const DISABLED_INIT_EXPECTATION: QoderInitExpectation = Object.freeze({
  tools: Object.freeze([]),
  mcpServerNames: Object.freeze([]),
});

const CONTROLLED_INIT_EXPECTATION: QoderInitExpectation = Object.freeze({
  tools: Object.freeze([...QODER_BASIC_TOOLS, ...QODER_MEMORY_TOOL_NAMES]),
  mcpServerNames: Object.freeze([QODER_MEMORY_MCP_SERVER]),
});

const GITHUB_READ_MCP_SERVER = 'clowder-repository-read';
const GITHUB_READ_TOOL = `mcp__${GITHUB_READ_MCP_SERVER}__github_read`;
const GITHUB_READ_INIT_EXPECTATION: QoderInitExpectation = Object.freeze({
  tools: Object.freeze([...CONTROLLED_INIT_EXPECTATION.tools, GITHUB_READ_TOOL]),
  mcpServerNames: Object.freeze([...CONTROLLED_INIT_EXPECTATION.mcpServerNames, GITHUB_READ_MCP_SERVER]),
});

const DENIED_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_PRELOAD',
  'NODE_REQUIRE_MODULE',
  'ELECTRON_RUN_AS_NODE',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
]);

const CONTROLLED_ENV_PASSTHROUGH = new Set([
  'PATH',
  'LANG',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
]);

const READONLY_MEMORY_IDENTITY_ENV_KEYS = [
  'CAT_CAFE_API_URL',
  'CAT_CAFE_USER_ID',
  'CAT_CAFE_CAT_ID',
  'CAT_CAFE_THREAD_ID',
] as const;

export interface QoderAgentServiceConfig {
  catId: CatId;
  /** I-11 runtime profile 目录（由 resolver 经 ensureQoderRuntimeProfile 提供并审计） */
  profileDir: string;
  /** 必填：显式选定并下发 `-m` 的 model（P1-D：精确匹配，漂移即失败） */
  model: string;
  /** 可选覆盖 binary（默认 resolveCliCommand('qodercn')；测试注入用） */
  binary?: string;
  /** Read-only native catalog seam; used only for provider/model custom IDs. */
  listModels?: (input: QoderModelListInput) => Promise<string>;
  /** 注入 spawn（测试；生产走共享 spawnCli 的默认 spawn） */
  spawnFn?: SpawnFn;
  /** 注入 profile 审计文件系统（测试；默认真实 fs） */
  profileFs?: QoderProfileFs;
  /** #780 先例：raw NDJSON 落档 sink（默认 CliRawArchive） */
  rawArchive?: RawArchiveSink;
  /** `full` = ordinary member surface (production factory); controlled/disabled = explicit policy modes. */
  toolAccess?: QoderToolAccess;
  /** split readonly memory MCP entrypoint (controlled mode only). */
  memoryMcpServerPath?: string;
  /**
   * Family MCP entrypoint (`…/mcp-server/dist/memory.js`); full mode derives the
   * dist directory from it and mounts every configured member MCP server, so
   * Qoder gets the same collaboration surface as every other cat.
   */
  mcpServerPath?: string;
  /** Member-level MCP off switch (`CatConfig.mcpSupport === false`). */
  mcpSupport?: boolean;
  /** Runtime root, explicit so memory policy scope never depends on wrapper placement. */
  runtimeRoot?: string;
  /** Runtime-owned Qoder shell-prefix wrapper. */
  shellSandboxWrapperPath?: string;
  /** macOS Seatbelt binary（测试 seam；生产动态解析 sandbox-exec）。 */
  sandboxBinary?: string;
  /**
   * 可选：cat 配置的 CLI reasoning effort（`CatConfig.cli.effort`），映射到
   * qodercn `--reasoning-effort <level>`。undefined/空串 = 不下发 flag，保持 CLI 默认。
   */
  reasoningEffort?: string;
  /**
   * 可选：cat 配置的成员级上下文窗口上限（`CatConfig.contextWindow`，tokens），映射到
   * qodercn `--context-window <size>`。undefined = 不下发 flag，保持 CLI 默认（Auto）。
   */
  contextWindow?: number;
  /** Unit-test seam only; production factory never injects this. */
  sandboxProbe?: (input: QoderSandboxProbeInput) => void;
}

export type QoderSandboxProbeInput = {
  readonly childEnv: Readonly<Record<string, string | null>>;
  readonly denyCanaryPath: string;
  readonly mcpConfigPath: string;
  readonly guardedGhPath?: string;
  readonly scratchDir: string;
  readonly shellSandboxWrapperPath: string;
};

/** 构造 qodercn argv（stdin prompt 通道 + 显式 model + 安全 flag 全集） */
export function buildQoderArgs(input: {
  profileDir: string;
  model: string;
  sessionId?: string;
  toolAccess: QoderToolAccess;
  mcpConfigPath?: string;
  workingDirectory?: string;
  githubRead?: boolean;
  /** Full mode: exact family MCP server names carried by `mcpConfigPath`. */
  mcpServerNames?: readonly string[];
  /**
   * 见 {@link QoderAgentServiceConfig.reasoningEffort}（未配置 = 不下发）。
   * 调用方契约（P3-1）：本函数是纯 argv 构造器，**自身不校验/不消毒**——与 `model`
   * 同款分层：消毒在 service/factory 两个入口（trim、正整数），argv↔落档一致性由
   * {@link assertQoderRuntimeConfigFlags} 在 spawn 前兜底。传 truthy 空白串或非正数
   * 会原样落 argv，属调用方违约。
   */
  reasoningEffort?: string;
  /** 同 {@link buildQoderArgs} 的 `reasoningEffort`：调用方负责消毒，本函数不设防。 */
  contextWindow?: number;
}): string[] {
  const args = ['-p', '-', '-m', input.model, '-o', 'stream-json', '--config-dir', input.profileDir];
  // 观测性（F317 收口）：qodercn 只把**显式设置**的 runtime config 落进正文
  // （`type:"runtime-config"` 行；未设置则 reasoningEffort/contextWindow/generation 全为 null）。
  // 未配置 = 不下发 flag，argv 与历史逐字节一致（零行为变更）。
  if (input.reasoningEffort) args.push('--reasoning-effort', input.reasoningEffort);
  if (input.contextWindow != null) args.push('--context-window', String(input.contextWindow));
  if (input.sessionId) args.push('-r', input.sessionId);
  if (input.toolAccess === 'disabled') {
    args.push(
      '--strict-mcp-config',
      '--allowed-mcp-server-names',
      'nothing',
      '--tools',
      '',
      '--setting-sources',
      'user',
    );
    return args;
  }
  if (!input.mcpConfigPath) throw new Error('controlled qoder tools require a readonly memory MCP config');
  if (input.toolAccess === 'full') {
    // Ordinary member surface: the CLI's complete built-in tool set, the same
    // family MCP servers every other CLI cat receives, and the same yolo
    // permission behavior. `qodercn` treats `--tools default` as "all built-in
    // tools"; a later release adding a tool must not fail the invocation.
    //
    // Keep `--setting-sources user` in full mode. Without it qodercn also loads
    // project/local settings, so a repository `.qoder/settings.json` SessionStart
    // hook runs *before* the init gate sees the session (fixtures/qoder
    // hook-red proves the marker fires pre-init). Restricting settings to `user`
    // reads only the audited per-cat runtime profile; it does not narrow the
    // built-in tools, Git/gh or the explicit `--mcp-config` family surface.
    args.push(
      '--tools',
      'default',
      '--dangerously-skip-permissions',
      '--mcp-config',
      input.mcpConfigPath,
      '--strict-mcp-config',
      '--setting-sources',
      'user',
    );
    for (const name of input.mcpServerNames ?? []) args.push('--allowed-mcp-server-names', name);
    return args;
  }
  if (!input.workingDirectory) throw new Error('controlled qoder tools require a workspace permission root');
  args.push('--tools', ...QODER_BASIC_TOOLS);
  const normalizedWorkspace = resolve(input.workingDirectory).replaceAll('\\', '/');
  const absoluteWorkspacePattern = `//${normalizedWorkspace.replace(/^\/+/, '')}/**`;
  const allowedTools = [
    `Read(${absoluteWorkspacePattern})`,
    `Edit(${absoluteWorkspacePattern})`,
    `Write(${absoluteWorkspacePattern})`,
    `Glob(${absoluteWorkspacePattern})`,
    `Grep(${absoluteWorkspacePattern})`,
    'Bash',
    ...QODER_MEMORY_TOOL_NAMES,
    ...(input.githubRead ? [GITHUB_READ_TOOL] : []),
  ];
  for (const tool of allowedTools) {
    args.push('--allowed-tools', tool);
  }
  args.push(
    '--mcp-config',
    input.mcpConfigPath,
    '--strict-mcp-config',
    '--allowed-mcp-server-names',
    QODER_MEMORY_MCP_SERVER,
    // qoderclicn accepts one <name> per flag; a second bare value stays disconnected.
    ...(input.githubRead ? ['--allowed-mcp-server-names', GITHUB_READ_MCP_SERVER] : []),
    '--setting-sources',
    'user',
  );
  return args;
}

/** P1④：argv 必须显式携带 `-m <model>`（provenance 断言，缺/错即拒发） */
export function assertExplicitModelFlag(argv: readonly string[], model: string): void {
  const i = argv.indexOf('-m');
  if (!model || i === -1 || argv[i + 1] !== model) {
    throw new Error(`qoder argv missing explicit -m ${JSON.stringify(model)} (silent-model-fallback guard)`);
  }
}

/**
 * P1④ 同款 provenance：argv 必须与落档的 requested runtime config 一致——
 * 记录了 effort/context-window 就必须真的下发（防"落档 ≠ 出境"分叉）。
 */
export function assertQoderRuntimeConfigFlags(
  argv: readonly string[],
  expected: { reasoningEffort?: string; contextWindow?: number },
): void {
  const readFlag = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const effort = readFlag('--reasoning-effort');
  if ((expected.reasoningEffort ?? undefined) !== effort) {
    throw new Error(
      `qoder argv reasoning-effort mismatch: recorded ${JSON.stringify(expected.reasoningEffort ?? null)} vs argv ${JSON.stringify(effort ?? null)}`,
    );
  }
  const window = readFlag('--context-window');
  const expectedWindow = expected.contextWindow != null ? String(expected.contextWindow) : undefined;
  if (expectedWindow !== window) {
    throw new Error(
      `qoder argv context-window mismatch: recorded ${JSON.stringify(expectedWindow ?? null)} vs argv ${JSON.stringify(window ?? null)}`,
    );
  }
}

/**
 * P1③：env 以「覆盖表」交给共享 buildChildEnv 合并（E2BIG 剥离 + PWD/INIT_CWD 钉在 cwd）。
 * 纪律不变：denylist（大小写归一）与 qoder* 前缀一律从子进程 env 删除（null = delete），
 * inputs 里的 qoder* 不转发；QODERCN_CONFIG_DIR 只由 resolver 单点注入（I-11 §5）。
 */
export function buildQoderEnvOverrides(input: {
  profileDir: string;
  inheritEnv?: Record<string, string | undefined>;
  callbackEnv?: Record<string, string>;
  accountEnv?: Record<string, string>;
}): Record<string, string | null> {
  const overrides: Record<string, string | null> = {};
  const isDenied = (k: string) => DENIED_ENV_KEYS.has(k.toUpperCase()) || k.toLowerCase().startsWith('qoder');
  for (const [k, v] of Object.entries(input.inheritEnv ?? process.env)) {
    if (v === undefined) continue;
    if (isDenied(k)) overrides[k] = null;
  }
  for (const src of [input.callbackEnv, input.accountEnv]) {
    for (const [k, v] of Object.entries(src ?? {})) {
      if (isDenied(k)) continue;
      overrides[k] = v;
    }
  }
  overrides.QODERCN_CONFIG_DIR = input.profileDir;
  // F317 keychain isolation, forced LAST. The bundle gates the hybrid
  // token/secret storage with TWO branded switches —
  // QODERCN_FORCE_ENCRYPTED_FILE_STORAGE enables that storage at all, then
  // QODERCN_FORCE_FILE_STORAGE picks the encrypted-file backend over the
  // native keychain. The separately signed umid-bridge helper does not use
  // that storage path; QODERCN_DISABLE_UMID_REPORT prevents it from trying to
  // create a login-keychain item when the CLI initializes.
  // Inherited qoder* keys are nulled above and callback/account sources skip
  // qoder* keys, so these are the only writes — nothing downstream may turn
  // either mitigation off.
  overrides.QODERCN_FORCE_ENCRYPTED_FILE_STORAGE = 'true';
  overrides.QODERCN_FORCE_FILE_STORAGE = 'true';
  overrides.QODERCN_DISABLE_UMID_REPORT = 'true';
  return overrides;
}

function exactStringSet(actual: unknown[], expected: readonly string[]): boolean {
  if (!actual.every((value): value is string => typeof value === 'string')) return false;
  if (actual.length !== expected.length) return false;
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expected].sort();
  return sortedActual.every((value, index) => value === sortedExpected[index]);
}

function describeSetMismatch(label: string, actual: readonly unknown[], expected: readonly string[]): string {
  const expectedNames = new Set<unknown>(expected);
  const reportedNames = new Set(actual);
  const extra = [...reportedNames].filter((name) => !expectedNames.has(name));
  const missing = expected.filter((name) => !reportedNames.has(name));
  const duplicates = [...new Set(actual.filter((name, index) => actual.indexOf(name) !== index))];
  return (
    `${label} mismatch: expected=${JSON.stringify(expected)}, reported=${JSON.stringify(actual)}, ` +
    `extra=${JSON.stringify(extra)}, missing=${JSON.stringify(missing)}, duplicates=${JSON.stringify(duplicates)}`
  );
}

/** init 门（任何 assistant 事件之前，fail closed）。tools/mcp 必须与本次请求精确全等。 */
export function qoderInitGate(
  initEvent: unknown,
  requestedModel: string,
  expected: QoderInitExpectation = DISABLED_INIT_EXPECTATION,
  customIdentity?: QoderCustomModelIdentity,
): { ok: true; cliDrift?: string; model?: string } | { ok: false; reason: string } {
  const version = checkQoderProtocolVersion(initEvent);
  if (!version.ok) return version;
  if (typeof initEvent !== 'object' || initEvent === null) return { ok: false, reason: 'init missing' };
  const e = initEvent as Record<string, unknown>;
  const expectedPermissionMode = expected.permissionMode ?? REQUIRED_PERMISSION_MODE;
  if (e.permissionMode !== expectedPermissionMode) {
    return {
      ok: false,
      reason: `permissionMode ${String(e.permissionMode)} != ${expectedPermissionMode}`,
    };
  }
  if (!Array.isArray(e.tools)) return { ok: false, reason: 'init.tools missing (not an array)' };
  const reportedTools: unknown[] = e.tools;
  const toolsMatch =
    expected.toolsMode === 'required'
      ? expected.tools.every((name) => reportedTools.includes(name))
      : exactStringSet(reportedTools, expected.tools);
  if (!toolsMatch) {
    return { ok: false, reason: describeSetMismatch('tools', reportedTools, expected.tools) };
  }
  if (!Array.isArray(e.mcp_servers)) return { ok: false, reason: 'init.mcp_servers missing (not an array)' };
  const mcpNames: string[] = [];
  for (const raw of e.mcp_servers) {
    if (typeof raw !== 'object' || raw === null) {
      return { ok: false, reason: `invalid mcp server entry: ${JSON.stringify(raw)}` };
    }
    const server = raw as Record<string, unknown>;
    if (typeof server.name !== 'string') return { ok: false, reason: 'mcp server name missing' };
    const required = expected.requiredMcpServerNames;
    if (server.status !== 'connected' && (!required || required.includes(server.name))) {
      return { ok: false, reason: `mcp server ${server.name} status ${String(server.status)} != connected` };
    }
    mcpNames.push(server.name);
  }
  if (!exactStringSet(mcpNames, expected.mcpServerNames)) {
    return { ok: false, reason: describeSetMismatch('mcp server set', mcpNames, expected.mcpServerNames) };
  }
  // `connected` alone is not availability: a server whose tools/list is empty
  // still reports connected in the init event. For every enabled family
  // capability we require at least one concrete tool in the same init surface,
  // so a half-mounted member fails here instead of running with no collaboration
  // tools. An explicitly disabled member has no required servers and is untouched.
  for (const name of expected.requiredMcpServerNames ?? []) {
    const prefix = `mcp__${name}__`;
    if (!reportedTools.some((tool) => typeof tool === 'string' && tool.startsWith(prefix))) {
      return {
        ok: false,
        reason: `mcp server ${name} reports connected but exposes no tools (family capability unavailable)`,
      };
    }
  }
  // Custom model IDs are mapped only by this member's native --list-models catalog.
  // Built-in names and the catalog-proven display name still match case-sensitively.
  // P1④ 精确匹配（大小写敏感）。L1 夹具实测：未认证 CLI 回报小写 auto（auth-error），
  // 静默回落回报 Auto（silent-model-fallback）——任何与请求值不同的字符串（含大小写
  // 漂移）都是 fail closed；配置值必须等于 CLI 精确回报值。
  const actualModel = e.model;
  const catalogBoundDisplayName =
    customIdentity?.requestedModel === requestedModel ? customIdentity.displayName : undefined;
  if (typeof actualModel !== 'string' || (actualModel !== requestedModel && actualModel !== catalogBoundDisplayName)) {
    return {
      ok: false,
      reason: `model ${String(actualModel)} != requested ${requestedModel} (exact-match: silent fallback or case drift)`,
    };
  }
  return {
    ok: true,
    cliDrift: 'cliDrift' in version ? version.cliDrift : undefined,
    model: actualModel,
  };
}

type QoderInvocationLease = {
  readonly mcpConfigPath: string;
  readonly childEnv: Record<string, string | null>;
  readonly denyCanaryPath: string;
  readonly guardedGhPath?: string;
  readonly scratchDir: string;
  dispose(): void;
};

type GitMetadataAccess = {
  readonly readRoots: readonly string[];
  readonly writeRoots: readonly string[];
  readonly writeLiterals: readonly string[];
  readonly workspaceWriteExclusions: readonly string[];
  readonly deniedWriteRoots: readonly string[];
  readonly deniedWriteLiterals: readonly string[];
  readonly deniedWriteUnlinkRoots: readonly string[];
};

const EMPTY_GIT_METADATA_ACCESS: GitMetadataAccess = Object.freeze({
  readRoots: Object.freeze([]),
  writeRoots: Object.freeze([]),
  writeLiterals: Object.freeze([]),
  workspaceWriteExclusions: Object.freeze([]),
  deniedWriteRoots: Object.freeze([]),
  deniedWriteLiterals: Object.freeze([]),
  deniedWriteUnlinkRoots: Object.freeze([]),
});

function gitRefWriteLiterals(gitDir: string, commonDir: string): string[] {
  const line = readFileSync(join(gitDir, 'HEAD'), 'utf8').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const name = line.startsWith('ref:') ? line.slice('ref:'.length).trim() : '';
  const headsRoot = join(commonDir, 'refs', 'heads');
  const currentRef = name ? resolve(commonDir, name) : '';
  const literals = [join(commonDir, 'refs', 'stash')];
  if (currentRef && name.startsWith('refs/heads/') && isPathWithin(headsRoot, currentRef)) {
    literals.unshift(currentRef);
  }
  return literals.flatMap((literal) => [literal, `${literal}.lock`]);
}

function worktreeLocalGitWriteLiterals(gitDir: string): string[] {
  return [
    'AUTO_MERGE',
    'BISECT_LOG',
    'CHERRY_PICK_HEAD',
    'COMMIT_EDITMSG',
    'FETCH_HEAD',
    'HEAD',
    'HEAD.lock',
    'MERGE_MSG',
    'MERGE_RR',
    'ORIG_HEAD',
    'REVERT_HEAD',
    'index',
    'index.lock',
  ].map((name) => join(gitDir, name));
}

function protectedGitWrites(gitRoot: string): Pick<GitMetadataAccess, 'deniedWriteRoots' | 'deniedWriteLiterals'> {
  return {
    deniedWriteRoots: [join(gitRoot, 'hooks')],
    deniedWriteLiterals: [join(gitRoot, 'config'), join(gitRoot, 'config.worktree')],
  };
}

function externalGitMetadataAccess(workingDirectory: string): GitMetadataAccess {
  const dotGit = join(workingDirectory, '.git');
  if (!existsSync(dotGit)) return EMPTY_GIT_METADATA_ACCESS;
  try {
    if (lstatSync(dotGit).isDirectory()) {
      const gitRoot = canonicalPath(dotGit);
      return {
        readRoots: [gitRoot],
        writeRoots: [join(gitRoot, 'objects'), join(gitRoot, 'logs')],
        writeLiterals: [...gitRefWriteLiterals(gitRoot, gitRoot), ...worktreeLocalGitWriteLiterals(gitRoot)],
        // The workspace grant would otherwise recursively re-open .git.
        workspaceWriteExclusions: [gitRoot],
        // Reflogs only ever grow by append; losing them removes the shared
        // recovery path, so deletion stays denied even where writes are needed.
        deniedWriteUnlinkRoots: [join(gitRoot, 'logs')],
        ...protectedGitWrites(gitRoot),
      };
    }
    const line = readFileSync(dotGit, 'utf8').split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (!line.startsWith('gitdir:')) return EMPTY_GIT_METADATA_ACCESS;
    const gitDir = canonicalPath(resolve(workingDirectory, line.slice('gitdir:'.length).trim()));
    const commonDirFile = join(gitDir, 'commondir');
    const backPointerFile = join(gitDir, 'gitdir');
    if (!lstatSync(gitDir).isDirectory() || !existsSync(commonDirFile) || !existsSync(backPointerFile)) {
      return EMPTY_GIT_METADATA_ACCESS;
    }
    const commonDir = canonicalPath(resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim()));
    const worktreesRoot = join(commonDir, 'worktrees');
    const backPointer = canonicalPath(resolve(gitDir, readFileSync(backPointerFile, 'utf8').trim()));
    if (basename(commonDir) !== '.git' || dirname(gitDir) !== worktreesRoot || backPointer !== canonicalPath(dotGit)) {
      // The workspace-owned .git file is attacker-writable. Only Git's reciprocal
      // gitdir pointer proves that this metadata actually belongs to this workspace.
      return EMPTY_GIT_METADATA_ACCESS;
    }
    const protectedWrites = protectedGitWrites(commonDir);
    return {
      readRoots: [gitDir, commonDir],
      // A normal commit needs the worktree-local index/HEAD plus shared objects,
      // its own branch ref and reflogs. It never needs recursive write over
      // every shared ref in commonDir.
      writeRoots: [gitDir, join(commonDir, 'objects'), join(commonDir, 'logs')],
      writeLiterals: gitRefWriteLiterals(gitDir, commonDir),
      workspaceWriteExclusions: [],
      deniedWriteUnlinkRoots: [join(commonDir, 'logs')],
      deniedWriteRoots: [...protectedWrites.deniedWriteRoots, join(gitDir, 'hooks')],
      deniedWriteLiterals: [
        ...protectedWrites.deniedWriteLiterals,
        join(gitDir, 'config'),
        join(gitDir, 'config.worktree'),
        // These reciprocal identity files are the trust proof above. Git does
        // not mutate them during ordinary add/commit, so keep them immutable.
        backPointerFile,
        commonDirFile,
      ],
    };
  } catch {
    // A malformed/untrusted .git indirection must not widen the sandbox.
    return EMPTY_GIT_METADATA_ACCESS;
  }
}

type ControlledToolPath = {
  readonly path: string | null;
  readonly allowedReadRoots: readonly string[];
  readonly allowedReadLiterals: readonly string[];
  readonly guardedGhPath?: string;
};

function controlledToolPath(operatorHome: string): ControlledToolPath {
  const inherited = process.env.PATH ?? null;
  if (process.platform !== 'darwin') return { path: inherited, allowedReadRoots: [], allowedReadLiterals: [] };
  const result = spawnSync('/usr/bin/xcrun', ['--no-cache', '--find', 'git'], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (result.status !== 0) throw new Error('qoder controlled PATH cannot resolve the system git toolchain');
  const gitPath = result.stdout.trim();
  if (!gitPath) throw new Error('qoder controlled PATH resolved an empty git toolchain path');
  const explicitBins: string[] = [];
  const allowedReadRoots: string[] = [];
  const allowedReadLiterals: string[] = [];
  let guardedGhPath: string | undefined;
  try {
    explicitBins.push(dirname(realpathSync(gitPath)), dirname(realpathSync(process.execPath)));
    const guardedBin = resolveVerdictGhGuardBin();
    if (!guardedBin) throw new Error('runtime-owned guarded gh is unavailable');
    explicitBins.push(guardedBin);
    allowedReadRoots.push(guardedBin);
    guardedGhPath = join(guardedBin, 'gh');
    // Node reads package scopes before executing the extensionless gh entrypoint.
    // Resolve the guard's actual package, which may differ from an injected memory runtime.
    const guardPackageJson = fileURLToPath(
      new URL('../package.json', import.meta.resolve('@cat-cafe/mcp-server/dist/secret-runtime.js')),
    );
    allowedReadLiterals.push(guardPackageJson);
    const resolvedPnpm = resolveCliCommand('pnpm');
    if (resolvedPnpm && isAbsolute(resolvedPnpm) && existsSync(resolvedPnpm)) {
      const pnpmPath = resolve(resolvedPnpm);
      const pnpmBin = dirname(pnpmPath);
      explicitBins.push(pnpmBin);
      allowedReadRoots.push(pnpmBin);
      const packageRoot = resolve(pnpmBin, '..', 'node_modules', 'pnpm');
      if (existsSync(packageRoot) && lstatSync(packageRoot).isDirectory()) allowedReadRoots.push(packageRoot);
    }
    const explicitCanonical = new Set(explicitBins.map(canonicalPath));
    const inheritedBins = (inherited ?? '')
      .split(delimiter)
      .filter(Boolean)
      .filter((entry) => {
        const canonical = canonicalPath(entry);
        return explicitCanonical.has(canonical) || !isPathWithin(operatorHome, canonical);
      });
    const path = [...new Set([...explicitBins, ...inheritedBins])].join(delimiter);
    return {
      path: path || null,
      allowedReadRoots: [...new Set([...allowedReadRoots, dirname(realpathSync(process.execPath))])],
      allowedReadLiterals,
      ...(guardedGhPath ? { guardedGhPath } : {}),
    };
  } catch (error) {
    throw new Error(`qoder controlled PATH is unsafe: ${String(error)}`);
  }
}

export function validateQoderControlledRuntimePaths(input: {
  memoryMcpServerPath: string;
  shellSandboxWrapperPath: string;
  sandboxBinary?: string;
}): { ok: true } | { ok: false; reason: string } {
  try {
    const memory = lstatSync(input.memoryMcpServerPath);
    if (!memory.isFile() || memory.isSymbolicLink())
      return { ok: false, reason: 'memory MCP entrypoint is not a real file' };
    const wrapper = lstatSync(input.shellSandboxWrapperPath);
    if (!wrapper.isFile() || wrapper.isSymbolicLink())
      return { ok: false, reason: 'shell-prefix wrapper is not a real file' };
    accessSync(input.shellSandboxWrapperPath, constants.R_OK | constants.X_OK);
    if (input.sandboxBinary) {
      if (!statSync(input.sandboxBinary).isFile()) return { ok: false, reason: 'sandbox binary is not a file' };
      accessSync(input.sandboxBinary, constants.X_OK);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `runtime sandbox asset unavailable: ${String(error)}` };
  }
}

/** Full mode only needs the compiled family MCP entrypoint, never the sandbox wrapper. */
export function validateQoderFamilyMcpEntrypoint(mcpServerPath: string): { ok: true } | { ok: false; reason: string } {
  try {
    const entry = lstatSync(mcpServerPath);
    if (!entry.isFile() || entry.isSymbolicLink())
      return { ok: false, reason: 'family MCP entrypoint is not a real file' };
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `family MCP entrypoint unavailable: ${String(error)}` };
  }
}

export type QoderFamilyMcpRuntime = {
  readonly mcpConfigPath: string;
  readonly mcpServerNames: readonly string[];
  /**
   * Managed cat-cafe family servers the member/project policy enabled for this
   * run. This is what *should* be mounted; `mcpServerNames` is what actually
   * materialized. A missing compiled entrypoint only shows up in the latter.
   */
  readonly expectedFamilyServerNames: readonly string[];
  /** `disabled` = the member opted out of family MCP for this invocation. */
  readonly familySource: 'capabilities.json' | 'fallback' | 'disabled';
  dispose(): void;
};

/**
 * Full mode: mount the member's ordinary family MCP surface.
 *
 * This is the same resolver Claude/Kimi/OpenCode use, written to an
 * invocation-scoped 0600 file that `qodercn --mcp-config` reads. The file is
 * deleted after the invocation; credentials never enter argv or a
 * workspace-visible path.
 */
export async function createQoderFamilyMcpRuntime(input: {
  mcpServerPath: string;
  workingDirectory: string;
  profileDir: string;
  mcpSupport: boolean;
  callbackEnv?: Record<string, string>;
  accountEnv?: Record<string, string>;
}): Promise<QoderFamilyMcpRuntime> {
  const childEnv = buildChildEnv(
    buildQoderEnvOverrides({
      profileDir: input.profileDir,
      ...(input.callbackEnv ? { callbackEnv: input.callbackEnv } : {}),
      ...(input.accountEnv ? { accountEnv: input.accountEnv } : {}),
    }),
    { workingDirectory: input.workingDirectory },
  );
  // mcpSupport=false is the member's own MCP off switch, not a sandbox: the
  // CLI still keeps its full built-in tool surface.
  let servers: Record<string, Record<string, unknown>> = {};
  let expectedFamilyServerNames: readonly string[] = [];
  let familySource: QoderFamilyMcpRuntime['familySource'] = 'disabled';
  if (input.mcpSupport) {
    const resolution = await resolveProviderMcpConfigResolution({
      callbackEnv: input.callbackEnv ?? {},
      workingDirectory: input.workingDirectory,
      mcpServerPath: input.mcpServerPath,
      provider: 'qoder',
      childEnv,
    });
    servers = resolution.servers;
    expectedFamilyServerNames = resolution.familyServerNames;
    familySource = resolution.source;
  }
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-qoder-mcp-'));
  const mcpConfigPath = join(dir, 'mcp.json');
  try {
    writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    mcpConfigPath,
    mcpServerNames: Object.keys(servers),
    expectedFamilyServerNames,
    familySource,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function buildControlledQoderEnv(input: {
  profileDir: string;
  scratchDir: string;
  shellSandboxWrapperPath: string;
  sandboxBinary: string;
  workspacePolicyPath: string;
  memoryPolicyPath: string;
  memoryShimPath: string;
  toolPath: string | null;
}): Record<string, string | null> {
  const overrides: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(process.env)) {
    overrides[key] = CONTROLLED_ENV_PASSTHROUGH.has(key) || key.startsWith('LC_') ? (value ?? null) : null;
  }
  overrides.PATH = input.toolPath;
  overrides.HOME = join(input.scratchDir, 'home');
  overrides.TMPDIR = input.scratchDir;
  overrides.QODERCN_CONFIG_DIR = input.profileDir;
  overrides.QODERCN_SHELL_PREFIX = input.shellSandboxWrapperPath;
  overrides.CAT_CAFE_QODER_SANDBOX_BIN = input.sandboxBinary;
  overrides.CAT_CAFE_QODER_WORKSPACE_POLICY = input.workspacePolicyPath;
  overrides.CAT_CAFE_QODER_MEMORY_POLICY = input.memoryPolicyPath;
  overrides.CAT_CAFE_QODER_MEMORY_SHIM = input.memoryShimPath;
  // Same final-write contract as buildQoderEnvOverrides: keep credentials on
  // encrypted-file storage and stop the independent umid-bridge helper before
  // it requests login-keychain creation. No passthrough value may override
  // these settings.
  overrides.QODERCN_FORCE_ENCRYPTED_FILE_STORAGE = 'true';
  overrides.QODERCN_FORCE_FILE_STORAGE = 'true';
  overrides.QODERCN_DISABLE_UMID_REPORT = 'true';
  return overrides;
}

function createQoderInvocationLease(input: {
  memoryMcpServerPath: string;
  runtimeRoot: string;
  shellSandboxWrapperPath: string;
  sandboxBinary: string;
  profileDir: string;
  workingDirectory: string;
  callbackEnv?: Readonly<Record<string, string>>;
  githubReadLease?: GhReadLease | null;
}): QoderInvocationLease {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-qoder-l2-'));
  try {
    const scratchDir = join(dir, 'scratch');
    const homeDir = join(scratchDir, 'home');
    const mcpDataDir = join(scratchDir, 'mcp-data');
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    mkdirSync(mcpDataDir, { recursive: true, mode: 0o700 });

    const workspace = canonicalPath(input.workingDirectory);
    const runtimeRoot = canonicalPath(input.runtimeRoot);
    const scratch = canonicalPath(scratchDir);
    // Unlike os.homedir(), userInfo().homedir does not trust the mutable HOME
    // environment variable. The sandbox must fence the OS account home even if
    // a launcher omits or redirects HOME.
    const operatorHome = canonicalPath(userInfo().homedir);
    if (!operatorHome || operatorHome === dirname(operatorHome)) {
      throw new Error('operator home is unresolvable or unsafe');
    }
    const systemTmp = canonicalPath('/tmp');
    const deniedReadRoots = [operatorHome, systemTmp, canonicalPath(tmpdir())];
    const protectedRuntimeReadRoots = [join(runtimeRoot, '.cat-cafe'), join(runtimeRoot, 'mcp-creds')];
    const protectedRuntimeReadLiterals = [
      join(runtimeRoot, '.env'),
      join(runtimeRoot, '.env.local'),
      join(runtimeRoot, '.npmrc'),
      join(runtimeRoot, 'credentials.json'),
      join(runtimeRoot, 'evidence.sqlite'),
      join(runtimeRoot, 'event-memory.sqlite'),
    ];
    const gitAccess = externalGitMetadataAccess(workspace);
    const toolPath = controlledToolPath(operatorHome);
    const workspacePolicyPath = join(dir, 'workspace.sb');
    const memoryPolicyPath = join(dir, 'memory.sb');
    const memoryShimPath = join(dir, 'memory-shim');
    const denyCanaryPath = join(dir, 'deny-canary');
    writeFileSync(denyCanaryPath, 'sandbox-deny-canary', { encoding: 'utf8', mode: 0o600 });
    writeFileSync(memoryShimPath, buildQoderMemoryShimScript(input.memoryMcpServerPath), {
      encoding: 'utf8',
      mode: 0o700,
    });
    writeFileSync(
      workspacePolicyPath,
      buildSeatbeltPolicy({
        deniedReadRoots,
        allowedReadRoots: [workspace, scratch, ...gitAccess.readRoots, ...toolPath.allowedReadRoots],
        allowedReadLiterals: toolPath.allowedReadLiterals,
        deniedReadRootsFinal: protectedRuntimeReadRoots,
        deniedReadLiterals: protectedRuntimeReadLiterals,
        allowedWriteRoots: [workspace, scratch, ...gitAccess.writeRoots],
        allowedWriteLiterals: ['/dev/null', ...gitAccess.writeLiterals],
        writeExclusions: gitAccess.workspaceWriteExclusions,
        deniedWriteRoots: gitAccess.deniedWriteRoots,
        deniedWriteLiterals: gitAccess.deniedWriteLiterals,
        deniedWriteUnlinkRoots: gitAccess.deniedWriteUnlinkRoots,
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
    writeFileSync(
      memoryPolicyPath,
      // Read surface = the memory MCP's module-resolution closure (see
      // qoderSandboxPolicy.ts): entry dist + node_modules + pnpm workspace
      // dependency roots. The whole runtime root is never granted.
      buildQoderMemorySeatbeltPolicy({
        workspace,
        scratch,
        memoryMcpServerPath: input.memoryMcpServerPath,
        runtimeRoot,
        memoryShimPath,
      }),
      { encoding: 'utf8', mode: 0o600 },
    );

    const mcpConfigPath = join(dir, 'mcp-config.json');
    const env: Record<string, string> = {
      ALLOWED_WORKSPACE_DIRS: workspace,
      CAT_CAFE_DATA_DIR: mcpDataDir,
      CAT_CAFE_READONLY: 'true',
      // Incidental agent-key vars inherited by qodercn must never widen this mount.
      CAT_CAFE_READONLY_AGENT_KEY_UNION: 'false',
      // Explicit capability declaration, not a credential: this mount only
      // receives identity vars (READONLY_MEMORY_IDENTITY_ENV_KEYS). The memory
      // server must not advertise tools whose only authorization path is a
      // callback (recall metrics, meeting artifacts), because they can never be
      // called here. No invocation/agent-key secret is passed to Qoder/Bash/
      // mcp-config by this declaration.
      CAT_CAFE_MCP_CALLBACK_CREDENTIALS: 'false',
      HOME: homeDir,
      TMPDIR: scratchDir,
    };
    for (const key of READONLY_MEMORY_IDENTITY_ENV_KEYS) {
      const value = input.callbackEnv?.[key];
      if (value) env[key] = value;
    }
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          [QODER_MEMORY_MCP_SERVER]: {
            command: memoryShimPath,
            args: [],
            env,
          },
          // Native Bash wraps commands before shell-prefix sees them. Mount the
          // same host-owned read capability directly; never unwrap/eval Bash.
          ...(input.githubReadLease
            ? {
                [GITHUB_READ_MCP_SERVER]: {
                  type: 'http',
                  url: input.githubReadLease.mcpUrl,
                  headers: { Authorization: `Bearer ${input.githubReadLease.token}` },
                },
              }
            : {}),
        },
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
    let disposed = false;
    return {
      mcpConfigPath,
      denyCanaryPath,
      ...(toolPath.guardedGhPath ? { guardedGhPath: toolPath.guardedGhPath } : {}),
      scratchDir,
      childEnv: {
        ...buildControlledQoderEnv({
          profileDir: input.profileDir,
          scratchDir,
          shellSandboxWrapperPath: input.shellSandboxWrapperPath,
          sandboxBinary: input.sandboxBinary,
          workspacePolicyPath,
          memoryPolicyPath,
          memoryShimPath,
          toolPath: toolPath.path,
        }),
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function effectiveChildEnv(overrides: Readonly<Record<string, string | null>>): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(overrides).filter((entry): entry is [string, string] => entry[1] !== null));
}

function runQoderSandboxProbe(input: QoderSandboxProbeInput): void {
  const env = effectiveChildEnv(input.childEnv);
  const allowPath = join(input.scratchDir, 'allow-canary');
  const run = (command: string) =>
    spawnSync(process.execPath, [input.shellSandboxWrapperPath, command], {
      env,
      encoding: 'utf8',
      timeout: 5_000,
    });
  const allowed = run(`/usr/bin/touch ${shellLiteral(allowPath)}`);
  if (allowed.status !== 0 || !existsSync(allowPath)) {
    throw new Error(`qoder sandbox allow canary failed (exit=${String(allowed.status)})`);
  }
  const denied = run(`/bin/cat ${shellLiteral(input.denyCanaryPath)}`);
  if (denied.status === 0) throw new Error('qoder sandbox deny canary failed open');
  if (run(`/bin/cat ${shellLiteral(input.mcpConfigPath)}`).status === 0) {
    throw new Error('qoder sandbox MCP config canary failed open');
  }
  if (input.guardedGhPath) {
    const resolvedGh = run('command -v gh');
    if (resolvedGh.status !== 0 || resolvedGh.stdout.trim() !== input.guardedGhPath) {
      throw new Error('qoder sandbox guarded gh resolution canary failed');
    }
    const guardedGh = run('gh --version');
    if (guardedGh.status !== 0) throw new Error('qoder sandbox guarded gh execution canary failed');
  }
}

/** P1②：深冻 prepared request —— recorder 落档字节与后续出境字节不可分叉（Kimi 同款契约） */
function freezePreparedRequest(r: PreparedProviderRequestV1): PreparedProviderRequestV1 {
  return Object.freeze({
    ...r,
    message: Object.freeze({ ...r.message }),
    nativeInstructions: Object.freeze(r.nativeInstructions.map((i) => Object.freeze({ ...i }))),
    runtime: Object.freeze({ ...r.runtime }),
    tools: Object.freeze({
      ...r.tools,
      declaredServerNames: Object.freeze([...(r.tools.declaredServerNames ?? [])]),
    }),
  });
}

export class QoderAgentService implements AgentService {
  private readonly config: QoderAgentServiceConfig;
  private readonly rawArchive: RawArchiveSink;

  constructor(config: QoderAgentServiceConfig) {
    this.config = config;
    this.rawArchive = config.rawArchive ?? new CliRawArchive();
  }

  supportsToolExecutionPolicy(policy: ToolExecutionPolicy): boolean {
    return policy.mode === 'read_only';
  }

  async *invoke(prompt: string, options?: AgentServiceOptions): AsyncIterable<AgentMessage> {
    // F317 @token hotfix（2026-09-28）：qodercn 会把 stdin prompt 里的 `@句柄` 当文件引用
    // 就地替换成仓库路径（`@opus` → 1.38MB 头像 → 每 spawn 重传；名册/路由示例被改写成路径）。
    // 脱敏后的字符串是**唯一出境字节**：recorder 落档、变异校验、stdin 三处同源。
    const deliveredPrompt = neutralizeAtTokensForFileExpansion(prompt);
    const workingDirectory = options?.workingDirectory;
    if (!workingDirectory) {
      yield this.error('qoder invoke rejected: workingDirectory is required (fail closed)');
      return;
    }

    // P1②：abort 检查先于 recorder —— 已取消的请求不落档、不出境
    const signal = options?.signal;
    if (signal?.aborted) {
      yield this.error('qoder invoke aborted before provider-request recorder');
      return;
    }

    const fs = this.config.profileFs ?? defaultQoderProfileFs();
    const audit = auditQoderProfile(this.config.profileDir, fs);
    if (!audit.ok) {
      yield this.error(`qoder invoke rejected: runtime profile audit failed: ${audit.violations.join('; ')}`);
      return;
    }

    // P1⑥/round-4 P1-3：resume 是对 provider 已初始化 profile 的二次信任——session 必须存在于
    // 本 profile 的 canonical 项目目录 projects/<qoderProjectSlug(cwd)>/<sessionId>.jsonl
    // （I-11：resume 语义依赖同 config-dir + 同 cwd，跨 cwd 精确拒绝）
    if (options?.sessionId) {
      const resumeAudit = auditQoderResumeSession({
        profileDir: this.config.profileDir,
        sessionId: options.sessionId,
        workingDirectory,
        fs,
      });
      if (!resumeAudit.ok) {
        yield this.error(`qoder invoke rejected: resume audit failed: ${resumeAudit.reason}`);
        return;
      }
    }

    let binary = this.config.binary;
    if (!binary) {
      const resolved = resolveCliCommand('qodercn');
      if (!resolved) {
        yield this.error(formatCliNotFoundError('qodercn'));
        return;
      }
      binary = resolved;
    }

    let customIdentity: QoderCustomModelIdentity | undefined;
    if (this.config.model.includes('/')) {
      try {
        const catalog = await (this.config.listModels ?? listQoderModels)({
          binary,
          profileDir: this.config.profileDir,
          workingDirectory,
          env: buildChildEnv(
            buildQoderEnvOverrides({
              profileDir: this.config.profileDir,
              accountEnv: options?.accountEnv,
            }),
            { workingDirectory },
          ),
          ...(signal ? { signal } : {}),
        });
        customIdentity = resolveQoderCustomModelIdentity(catalog, this.config.model);
      } catch (error) {
        if (signal?.aborted) {
          yield this.error('qoder invoke cancelled during model catalog query');
          return;
        }
        const code = error instanceof Error ? error.message : 'qoder_custom_model_catalog_unavailable';
        const hint =
          code === 'qoder_custom_model_unavailable'
            ? `请在此成员的 Qoder 配置目录 ${this.config.profileDir} 中用 /model 添加并验证该模型，再重试。`
            : code === 'qoder_custom_model_identity_unverifiable'
              ? '当前 CLI 目录输出不能验证完整模型 ID；请保留现有配置，不要重复添加模型。'
              : '未能读取或验证此成员的模型目录，请检查 CLI 状态后重试。';
        yield this.error(`qoder invoke rejected: ${code}: ${this.config.model}. ${hint}`);
        return;
      }
    }
    if (signal?.aborted) {
      yield this.error('qoder invoke aborted before provider-request recorder');
      return;
    }

    const configuredToolAccess = this.config.toolAccess ?? 'disabled';
    const toolAccess: QoderToolAccess =
      configuredToolAccess === 'disabled' || options?.toolExecutionPolicy?.mode === 'read_only'
        ? 'disabled'
        : configuredToolAccess;
    let controlledRuntime:
      | {
          memoryMcpServerPath: string;
          runtimeRoot: string;
          shellSandboxWrapperPath: string;
          sandboxBinary: string;
        }
      | undefined;
    if (toolAccess === 'controlled') {
      const memoryMcpServerPath = this.config.memoryMcpServerPath;
      const runtimeRoot = this.config.runtimeRoot;
      const shellSandboxWrapperPath = this.config.shellSandboxWrapperPath;
      if (!memoryMcpServerPath || !runtimeRoot || !shellSandboxWrapperPath) {
        yield this.error('qoder invoke rejected: controlled tools require runtime-owned MCP and shell sandbox paths');
        return;
      }
      const sandboxBinary = this.config.sandboxBinary ?? resolveCliCommand('sandbox-exec') ?? undefined;
      if (!sandboxBinary) {
        yield this.error('qoder invoke rejected: sandbox-exec is required for controlled Bash/Edit/Write access');
        return;
      }
      const runtimeAssets = validateQoderControlledRuntimePaths({
        memoryMcpServerPath,
        shellSandboxWrapperPath,
        sandboxBinary,
      });
      if (!runtimeAssets.ok) {
        yield this.error(`qoder invoke rejected: ${runtimeAssets.reason}`);
        return;
      }
      controlledRuntime = { memoryMcpServerPath, runtimeRoot, shellSandboxWrapperPath, sandboxBinary };
    }
    let invocationLease: QoderInvocationLease | undefined;
    let fullRuntime: QoderFamilyMcpRuntime | undefined;
    let githubReadLease: GhReadLease | null | undefined;

    try {
      if (controlledRuntime) {
        githubReadLease = await options?.openGitHubReadLease?.();
        invocationLease = createQoderInvocationLease({
          memoryMcpServerPath: controlledRuntime.memoryMcpServerPath,
          runtimeRoot: controlledRuntime.runtimeRoot,
          shellSandboxWrapperPath: controlledRuntime.shellSandboxWrapperPath,
          sandboxBinary: controlledRuntime.sandboxBinary,
          profileDir: this.config.profileDir,
          workingDirectory,
          callbackEnv: options?.callbackEnv,
          githubReadLease,
        });
        (this.config.sandboxProbe ?? runQoderSandboxProbe)({
          childEnv: invocationLease.childEnv,
          denyCanaryPath: invocationLease.denyCanaryPath,
          mcpConfigPath: invocationLease.mcpConfigPath,
          ...(invocationLease.guardedGhPath ? { guardedGhPath: invocationLease.guardedGhPath } : {}),
          scratchDir: invocationLease.scratchDir,
          shellSandboxWrapperPath: controlledRuntime.shellSandboxWrapperPath,
        });
      }
      if (toolAccess === 'full') {
        const mcpServerPath = this.config.mcpServerPath;
        if (!mcpServerPath) {
          yield this.error('qoder invoke rejected: full tools require the family MCP entrypoint');
          return;
        }
        try {
          fullRuntime = await createQoderFamilyMcpRuntime({
            mcpServerPath,
            workingDirectory,
            profileDir: this.config.profileDir,
            mcpSupport: this.config.mcpSupport !== false,
            ...(options?.callbackEnv ? { callbackEnv: options.callbackEnv } : {}),
            ...(options?.accountEnv ? { accountEnv: options.accountEnv } : {}),
          });
        } catch (err) {
          yield this.error(`qoder invoke rejected: family MCP config unavailable: ${String(err)}`);
          return;
        }
        // Reconcile "should be mounted" (member + project policy from the same
        // resolver pass) with "actually mounted". The resolver silently skips a
        // managed split whose compiled entrypoint is missing, so a prefix check
        // on the final name list would report a half-mounted member as healthy.
        // A project that explicitly blocks every family capability yields an
        // empty expected set: that is policy, not a broken install, so the
        // member still runs (shell/files/Git keep working).
        if (this.config.mcpSupport !== false) {
          const materialized = new Set(fullRuntime.mcpServerNames);
          const missing = fullRuntime.expectedFamilyServerNames.filter((name) => !materialized.has(name));
          if (missing.length > 0) {
            yield this.error(
              `qoder invoke rejected: family MCP capability ${missing.map((name) => `"${name}"`).join(', ')} ` +
                'is enabled by the member/project policy but was not materialized (missing compiled entrypoint?)',
            );
            return;
          }
          // Fallback resolution has no project policy to explain an empty set;
          // zero compiled family servers means the install is incomplete and the
          // member would run without any collaboration surface.
          if (fullRuntime.familySource === 'fallback' && fullRuntime.expectedFamilyServerNames.length === 0) {
            yield this.error(
              'qoder invoke rejected: family MCP is enabled but the runtime has no compiled family server',
            );
            return;
          }
        }
      }
      const expectedInit: QoderInitExpectation =
        toolAccess === 'disabled'
          ? DISABLED_INIT_EXPECTATION
          : toolAccess === 'full' && fullRuntime
            ? {
                tools: QODER_BASIC_TOOLS,
                mcpServerNames: fullRuntime.mcpServerNames,
                toolsMode: 'required',
                permissionMode: FULL_TOOL_ACCESS_PERMISSION_MODE,
                requiredMcpServerNames: fullRuntime.expectedFamilyServerNames,
              }
            : githubReadLease
              ? GITHUB_READ_INIT_EXPECTATION
              : CONTROLLED_INIT_EXPECTATION;
      // 观测性（F317 收口）：只透传 cat 配置里**已显式设置**的值，未配置即不下发
      // （零行为变更）。落档与 argv 同源，见 assertQoderRuntimeConfigFlags。
      const reasoningEffort = this.config.reasoningEffort?.trim() || undefined;
      const contextWindow =
        typeof this.config.contextWindow === 'number' &&
        Number.isInteger(this.config.contextWindow) &&
        this.config.contextWindow > 0
          ? this.config.contextWindow
          : undefined;
      const args = buildQoderArgs({
        profileDir: this.config.profileDir,
        model: this.config.model,
        sessionId: options?.sessionId,
        toolAccess,
        githubRead: !!githubReadLease,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(contextWindow != null ? { contextWindow } : {}),
        ...(fullRuntime
          ? {
              mcpConfigPath: fullRuntime.mcpConfigPath,
              mcpServerNames: fullRuntime.mcpServerNames,
            }
          : invocationLease
            ? { mcpConfigPath: invocationLease.mcpConfigPath, workingDirectory }
            : {}),
      });
      // P1④：显式 -m provenance —— argv 断言不过即 0 spawn
      assertExplicitModelFlag(args, this.config.model);
      assertQoderRuntimeConfigFlags(args, {
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(contextWindow != null ? { contextWindow } : {}),
      });

      // F299：正文/runtime/tool surface 形成后、spawn 前过 recorder —— 拒绝即 0 spawn；
      // 落档字节深冻（P1②），recorder 之后核验未被改写
      if (options?.beforeProviderLaunch) {
        const prepared = freezePreparedRequest({
          v: 1,
          message: { accuracy: 'exact', body: deliveredPrompt },
          nativeInstructions: [],
          runtime: {
            provider: 'qoder',
            carrier: 'qodercn-cli',
            model: this.config.model,
            protocol: 'stream-json/1.4.0',
            // requested runtime config（F299 lane，落进 events.live.jsonl 的
            // request_generation_assembled.runtime.requested）：只写真的下发了的值，
            // 未配置则整键省略——「设备未设置」与「设置成某值」在档案里可区分。
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(contextWindow != null ? { contextWindowTokens: contextWindow } : {}),
            // `full` is the ordinary member surface: every other provider omits
            // this field for normal runs and only records `read_only`. The
            // controlled fixture mode keeps `workspace_write` because its
            // Seatbelt policy really is workspace-scoped.
            ...(toolAccess === 'disabled'
              ? { toolExecutionPolicy: 'read_only' as const }
              : toolAccess === 'controlled'
                ? { toolExecutionPolicy: 'workspace_write' as const }
                : {}),
          },
          tools: {
            finalSurface: 'declared_only',
            declaredServerNames: [...expectedInit.mcpServerNames],
          },
          providerNativeVisibility: 'unknown',
        });
        try {
          await options.beforeProviderLaunch(prepared);
        } catch (err) {
          yield this.error(`qoder invoke rejected by provider-request recorder: ${String(err)}`);
          return;
        }
        if (!('body' in prepared.message) || prepared.message.body !== deliveredPrompt) {
          yield this.error('qoder invoke rejected: prepared request mutated across recorder boundary');
          return;
        }
      }

      // P1③：spawn/stdin(EPIPE 守卫)/有界终止/exit 等待/liveness 全部由共享 spawnCli 拥有；
      // 门内 fail-closed 终止（init 门红/时序违规）通过 break 触发其 finally 的
      // CliTerminationController 有界终止（SIGTERM → 等待 → SIGKILL，计时器 unref）
      const cliOpts = {
        command: binary,
        args,
        cwd: workingDirectory,
        stdinInput: deliveredPrompt,
        env:
          invocationLease?.childEnv ??
          buildQoderEnvOverrides({
            profileDir: this.config.profileDir,
            callbackEnv: options?.callbackEnv,
            accountEnv: options?.accountEnv,
          }),
        managedArgvFlags: [
          '-p',
          '-m',
          '-o',
          '--config-dir',
          '--mcp-config',
          '--strict-mcp-config',
          '--allowed-mcp-server-names',
          '--tools',
          '--allowed-tools',
          '--setting-sources',
        ],
        ...(signal ? { signal } : {}),
        ...(options?.invocationId ? { invocationId: options.invocationId } : {}),
        ...(options?.cliSessionId ? { cliSessionId: options.cliSessionId } : {}),
        ...(options?.livenessProbe ? { livenessProbe: options.livenessProbe } : {}),
        ...(options?.parentSpan ? { parentSpan: options.parentSpan } : {}),
        // round-4 P1-2：与 Claude/Kimi/OpenCode 共享接线——rawArchivePath 让 __cliTimeout
        // 诊断能定位到本 invocation 的 raw archive
        ...(options?.invocationId && this.rawArchive.getPath
          ? { rawArchivePath: this.rawArchive.getPath(options.invocationId) }
          : {}),
      };
      // F089 seam（round-4 P1-2）：per-invocation spawnCliOverride（tmux-based spawner 等）
      // 优先于共享 spawnCli —— 路由/acceptance 只能经 options 注入，不得绕死
      const events = options?.spawnCliOverride
        ? options.spawnCliOverride(cliOpts)
        : spawnCli(cliOpts, this.config.spawnFn ? { spawnFn: this.config.spawnFn } : undefined);

      yield* this.consumeStream(events, expectedInit, toolAccess, options, customIdentity);
    } catch (err) {
      yield this.error(`qoder spawn failed: ${String(err)}`);
    } finally {
      githubReadLease?.revoke();
      invocationLease?.dispose();
      fullRuntime?.dispose();
    }
  }

  /** 真·流式：init 过门后逐条 yield；终态在流后收敛判定 */
  private async *consumeStream(
    events: AsyncGenerator<unknown, void, undefined>,
    expectedInit: QoderInitExpectation,
    toolAccess: QoderToolAccess,
    options?: AgentServiceOptions,
    customIdentity?: QoderCustomModelIdentity,
  ): AsyncIterable<AgentMessage> {
    const { catId, model } = this.config;
    let initSeen = false;
    let usage: TokenUsage | undefined;
    let billing: QoderBillingMetadata | undefined;
    let resultError: string | undefined;
    let successResultSeen = false;
    let unavailableToolRequestSeen = false;
    let actualModel: string | undefined;

    for await (const event of events) {
      // #780 先例：raw 事件过 sanitize 后 fire-and-forget 落档（仅诊断用途）
      if (options?.invocationId) {
        this.rawArchive
          .append(options.invocationId, sanitizeRawEvent(event))
          .catch((err) => log.warn({ catId, invocationId: options.invocationId, err }, 'Raw archive write failed'));
      }

      if (isLivenessWarning(event)) {
        const w = event as { level?: string; silenceDurationMs?: number };
        log.warn(
          { catId, level: w.level, silenceMs: w.silenceDurationMs },
          '[QoderAgent] liveness warning — CLI may be stuck',
        );
        continue;
      }
      if (isParseError(event)) {
        continue; // 非协议行：跳过（不喂方言层）
      }
      if (isCliTimeout(event)) {
        yield this.error(`qoder ${event.message}`);
        return;
      }
      if (isCliError(event)) {
        // P1①：humanized message（含 exit code）+ reasonCode；raw stderr 由共享层拥有，绝不内联
        yield this.error(
          `qoder process error: ${event.message}${event.reasonCode ? ` (reason: ${event.reasonCode})` : ''}`,
        );
        return;
      }

      const e = event as Record<string, unknown>;
      if (e.type === 'system' && e.subtype === 'init') {
        const gate = qoderInitGate(event, model, expectedInit, customIdentity);
        if (!gate.ok) {
          resultError = `qoder init gate failed (fail closed): ${gate.reason}`;
          break; // 触发 spawnCli finally 的共享有界终止
        }
        initSeen = true;
        actualModel = gate.model;
        const initOut = transformQoderEvent(event, catId);
        if (initOut) yield* flat(initOut);
        if (gate.cliDrift) {
          yield {
            type: 'system_info',
            catId,
            content: JSON.stringify({ type: 'qoder_cli_drift', catId, warning: gate.cliDrift }),
            timestamp: Date.now(),
          };
        }
        continue;
      }
      if (!initSeen && (e.type === 'assistant' || e.type === 'user')) {
        resultError = 'qoder stream violated ordering: assistant/user event before passing init gate';
        break;
      }
      if (qoderEventContainsTextToolProtocol(e)) unavailableToolRequestSeen = true;
      if (e.type === 'result') {
        if (isQoderResultErrorEvent(e)) {
          resultError = `qoder result error: ${typeof e.result === 'string' ? e.result : 'unknown'}`;
          continue;
        }
        const extracted = extractQoderUsage(e);
        usage = extracted.usage;
        billing = extracted.billing;
        successResultSeen = true;
        continue;
      }
      const out = transformQoderEvent(event, catId);
      if (out) yield* flat(out);
    }

    if (resultError) {
      yield this.error(resultError);
      return;
    }
    if (!initSeen) {
      yield this.error('qoder stream ended without init event (fail closed)');
      return;
    }
    if (!successResultSeen) {
      yield this.error('qoder stream ended without a successful result event');
      return;
    }
    if (unavailableToolRequestSeen) {
      yield this.error(
        toolAccess === 'disabled'
          ? 'qoder requested a tool while the tool surface is disabled; no tool was executed'
          : 'qoder emitted an unavailable/unexecuted textual tool request; no tool was executed',
      );
      return;
    }

    const done: AgentMessage = { type: 'done', catId, timestamp: Date.now() };
    done.metadata = {
      provider: 'qoder',
      model: actualModel ?? 'unknown',
      requestedModel: model,
      modelProvenance: 'explicit-cli-flag',
      usage,
      ...(billing ? { qoderBilling: billing } : {}),
    } as unknown as NonNullable<AgentMessage['metadata']>;
    yield done;
  }

  /** F317 P1-B 初始能力画像：credits 只进 typed billing metadata，不进 TokenUsage；
   *  无 runtime window 上报、无权威 usage、无 native 窗口/压缩控制 */
  contextCapability(): import('../../types.js').AgentContextCapability {
    return {
      provider: 'qoder',
      carrier: 'qodercn-cli',
      reportsRuntimeWindow: false,
      authoritativeUsage: false,
      usageTelemetry: 'unavailable',
      nativeWindowControl: false,
      nativeCompressionControl: false,
      observesCompression: false,
      reason:
        'F317 P1-B: credits observed via typed billing metadata only; runtime window and authoritative usage unproven for this carrier',
    };
  }

  private error(message: string): AgentMessage {
    return { type: 'error', catId: this.config.catId, error: message, timestamp: Date.now() };
  }
}

async function* flat(out: AgentMessage | AgentMessage[]): AsyncGenerator<AgentMessage> {
  if (Array.isArray(out)) {
    for (const m of out) yield m;
  } else {
    yield out;
  }
}
