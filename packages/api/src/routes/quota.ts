/**
 * Quota Route — F051 真实猫粮额度 API
 *
 * 数据源（v3 对齐 ClaudeBar）：
 * 1. Claude: Anthropic OAuth API（/api/oauth/usage）+ ccusage CLI fallback
 * 2. Codex: OpenAI Wham API（/backend-api/wham/usage）+ PATCH 推送 fallback
 * 3. Gemini: Google internal API + PATCH 推送 fallback
 * 4. Kimi: CLI `/usage` 默认探测 + env-gated API fallback
 * 5. Antigravity: 本地 Language Server RPC + PATCH 推送 fallback
 *
 * 硬约束：看板值 = 官方 API 值，不二次换算。获取失败显示"获取失败"。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import * as pty from 'node-pty';
import { z } from 'zod';
import { resolveForClient } from '../config/account-resolver.js';
import { type CodexAccountLaunchDescriptor, resolveCodexAccountLaunch } from '../config/codex-account-launch.js';
import type { RoutingQuotaSnapshotObserver } from '../domains/routing-context/F051QuotaRoutingSignalAdapter.js';
import { resolveCliCommand } from '../utils/cli-resolve.js';
import { quotaCredentialVersion } from './accounts-quota-feedback.js';
import { fetchCodexQuota, readCodexWhamUsage } from './codex-quota-fetch.js';
import { type CodexQuotaAccess, readCodexQuotaViaAdapter } from './codex-quota-worker.js';
import {
  hasUnclosedSynchronizedOutput,
  parseKimiCliUsageOutput,
  parseKimiRelativeDurationMs,
  renderTerminalScreenRows,
} from './kimi-cli-usage-parser.js';

export { parseKimiCliUsageOutput, parseKimiRelativeDurationMs, renderTerminalScreenRows };

const execFileAsync = promisify(execFile);

// --- Types ---

/** ccusage blocks --json 的单个 billing block */
export interface CcusageBillingBlock {
  id: string;
  startTime: string;
  endTime: string;
  isActive: boolean;
  isGap: boolean;
  entries: number;
  totalTokens: number;
  costUSD: number;
  models: string[];
  burnRate: { tokensPerMinute: number; costPerHour: number } | null;
  projection: {
    totalTokens: number;
    totalCost: number;
    remainingMinutes: number;
  } | null;
}

export interface ClaudeQuota {
  platform: 'claude';
  activeBlock: CcusageBillingBlock | null;
  usageItems?: CodexUsageItem[];
  recentBlocks: CcusageBillingBlock[];
  officialError?: string;
  cliError?: string;
  error?: string;
  lastChecked: string | null;
}

export interface CodexUsageItem {
  label: string;
  usedPercent: number;
  percentKind?: 'used' | 'remaining';
  poolId?: string;
  resetsAt?: string;
  resetsText?: string;
}

export interface CodexQuota {
  platform: 'codex';
  usageItems: CodexUsageItem[];
  error?: string;
  lastChecked: string | null;
}

export interface GeminiQuota {
  platform: 'gemini';
  usageItems: CodexUsageItem[];
  error?: string;
  lastChecked: string | null;
}

export interface KimiQuota {
  platform: 'kimi';
  usageItems: CodexUsageItem[];
  error?: string;
  lastChecked: string | null;
  status?: 'ok' | 'unavailable';
  note?: string;
}

export interface AntigravityQuota {
  platform: 'antigravity';
  usageItems: CodexUsageItem[];
  error?: string;
  lastChecked: string | null;
}

export interface QuotaResponse {
  claude: ClaudeQuota;
  codex: CodexQuota;
  gemini: GeminiQuota;
  kimi: KimiQuota;
  antigravity: AntigravityQuota;
  fetchedAt: string;
}

export type QuotaProbeTargetPlatform = 'claude' | 'codex' | 'kimi' | 'antigravity';
export type QuotaProbeRuntimeStatus = 'ok' | 'error' | 'disabled';

export interface QuotaProbeAction {
  kind: 'refresh';
  method: 'POST';
  path: `/api/quota/refresh/${string}`;
  requiresInteractive: boolean;
}

export interface QuotaProbeDescriptor {
  // Stable probe identifier; the executable for the kimi-cli key is Kimi Code (kimi).
  id: 'claude-cli' | 'official-browser' | 'kimi-cli' | 'antigravity-placeholder';
  sourceKind: 'cli' | 'browser' | 'placeholder';
  refreshMode: 'manual' | 'scheduled';
  enabled: boolean;
  status: QuotaProbeRuntimeStatus;
  targets: QuotaProbeTargetPlatform[];
  actions: QuotaProbeAction[];
  reason: string;
}

export type QuotaRiskLevel = 'ok' | 'warn' | 'high';

export interface QuotaSummaryPlatform {
  id: QuotaProbeTargetPlatform;
  label: string;
  displayPercent: number | null;
  displayKind: 'used' | 'remaining' | null;
  utilizationPercent: number | null;
  status: 'ok' | 'warn' | 'error' | 'pending';
  note: string;
  lastChecked: string | null;
}

export interface QuotaSummaryResponse {
  fetchedAt: string;
  risk: {
    level: QuotaRiskLevel;
    reasons: string[];
    maxUtilization: number | null;
  };
  platforms: {
    codex: QuotaSummaryPlatform;
    claude: QuotaSummaryPlatform;
    kimi: QuotaSummaryPlatform;
    antigravity: QuotaSummaryPlatform;
  };
  probes: {
    official: Pick<QuotaProbeDescriptor, 'enabled' | 'status' | 'reason'>;
    claudeCli: Pick<QuotaProbeDescriptor, 'enabled' | 'status' | 'reason'>;
    kimi: Pick<QuotaProbeDescriptor, 'enabled' | 'status' | 'reason'>;
  };
  actions: {
    refreshOfficialPath: '/api/quota/refresh/official';
    refreshClaudePath: '/api/quota/refresh/claude';
    refreshKimiPath: '/api/quota/refresh/kimi';
  };
}

// --- In-memory cache ---

function createInitialClaudeCache(): ClaudeQuota {
  return {
    platform: 'claude',
    activeBlock: null,
    recentBlocks: [],
    lastChecked: null,
  };
}

function createInitialCodexCache(): CodexQuota {
  return {
    platform: 'codex',
    usageItems: [],
    lastChecked: null,
  };
}

function createInitialGeminiCache(): GeminiQuota {
  return {
    platform: 'gemini',
    usageItems: [],
    lastChecked: null,
  };
}

function createInitialKimiCache(): KimiQuota {
  return {
    platform: 'kimi',
    usageItems: [],
    lastChecked: null,
    status: 'unavailable',
    note: '暂无 Kimi CLI 额度数据，请先手动刷新。',
  };
}

function createInitialAntigravityCache(): AntigravityQuota {
  return {
    platform: 'antigravity',
    usageItems: [],
    lastChecked: null,
  };
}

let claudeCache: ClaudeQuota = createInitialClaudeCache();
let codexCache: CodexQuota = createInitialCodexCache();
let geminiCache: GeminiQuota = createInitialGeminiCache();
let kimiCache: KimiQuota = createInitialKimiCache();
let antigravityCache: AntigravityQuota = createInitialAntigravityCache();
let kimiCliProbeOverrideForTests: ((env?: NodeJS.ProcessEnv) => Promise<CodexUsageItem[]>) | null = null;

export function resetQuotaCachesForTests(): void {
  claudeCache = createInitialClaudeCache();
  codexCache = createInitialCodexCache();
  geminiCache = createInitialGeminiCache();
  kimiCache = createInitialKimiCache();
  antigravityCache = createInitialAntigravityCache();
  kimiCliProbeOverrideForTests = null;
}

export function setKimiCliProbeOverrideForTests(
  override: ((env?: NodeJS.ProcessEnv) => Promise<CodexUsageItem[]>) | null,
): void {
  kimiCliProbeOverrideForTests = override;
}

const OFFICIAL_REFRESH_ENABLED_ENV = 'QUOTA_OFFICIAL_REFRESH_ENABLED';
const CLAUDE_CREDENTIALS_PATH_ENV = 'CLAUDE_CREDENTIALS_PATH';
const CODEX_CREDENTIALS_PATH_ENV = 'CODEX_CREDENTIALS_PATH';
const KIMI_AUTH_TOKEN_ENV = 'KIMI_AUTH_TOKEN';
const KIMI_QUOTA_API_FALLBACK_ENABLED_ENV = 'KIMI_QUOTA_API_FALLBACK_ENABLED';
const KIMI_CLI_PROBE_TIMEOUT_MS = 15_000;
const KIMI_CLI_IDLE_SETTLE_MS = 2_500;

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  return raw === '1' || raw.toLowerCase() === 'true';
}

function hasOfficialProbeFailure(): boolean {
  const messages = [codexCache.error, claudeCache.officialError].filter((message): message is string =>
    Boolean(message),
  );
  return messages.some((message) => {
    if (/temporarily disabled/i.test(message)) return false;
    return /official fetch failed|OAuth failed|credentials/i.test(message);
  });
}

function isKimiQuotaApiFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyFlag(env[KIMI_QUOTA_API_FALLBACK_ENABLED_ENV]);
}

function isKimiCliProbeAvailable(): boolean {
  return kimiCliProbeOverrideForTests != null || Boolean(resolveCliCommand('kimi'));
}

function getKimiProbeStatus(env: NodeJS.ProcessEnv = process.env): QuotaProbeRuntimeStatus {
  const fallbackConfigured = isKimiQuotaApiFallbackEnabled(env) && Boolean(resolveKimiAuthToken(env));
  if (!isKimiCliProbeAvailable() && !fallbackConfigured) return 'disabled';
  if (kimiCache.error) return 'error';
  return kimiCache.status === 'ok' ? 'ok' : 'error';
}

export function listQuotaProbeDescriptors(env: NodeJS.ProcessEnv = process.env): QuotaProbeDescriptor[] {
  const officialRefreshEnabled = isTruthyFlag(env[OFFICIAL_REFRESH_ENABLED_ENV]);
  const officialStatus: QuotaProbeRuntimeStatus = !officialRefreshEnabled
    ? 'disabled'
    : hasOfficialProbeFailure()
      ? 'error'
      : 'ok';
  const claudeStatus: QuotaProbeRuntimeStatus = claudeCache.cliError ? 'error' : 'ok';
  const kimiStatus = getKimiProbeStatus(env);

  return [
    {
      id: 'claude-cli',
      sourceKind: 'cli',
      refreshMode: 'manual',
      enabled: true,
      status: claudeStatus,
      targets: ['claude'],
      actions: [
        {
          kind: 'refresh',
          method: 'POST',
          path: '/api/quota/refresh/claude',
          requiresInteractive: false,
        },
      ],
      reason:
        claudeStatus === 'error'
          ? (claudeCache.cliError ?? 'ccusage probe error')
          : 'Uses ccusage CLI output. No browser scraping.',
    },
    {
      id: 'official-browser',
      sourceKind: 'cli',
      refreshMode: 'manual',
      enabled: officialRefreshEnabled,
      status: officialStatus,
      targets: ['codex', 'claude'],
      actions: [
        {
          kind: 'refresh',
          method: 'POST',
          path: '/api/quota/refresh/official',
          requiresInteractive: false,
        },
      ],
      reason:
        officialStatus === 'disabled'
          ? 'Disabled by default for risk control. Set QUOTA_OFFICIAL_REFRESH_ENABLED=1 to enable.'
          : officialStatus === 'error'
            ? (codexCache.error ?? claudeCache.officialError ?? 'official OAuth probe error')
            : 'Enabled. Uses Claude/Codex OAuth APIs.',
    },
    {
      id: 'kimi-cli',
      sourceKind: 'cli',
      refreshMode: 'manual',
      enabled: kimiStatus !== 'disabled',
      status: kimiStatus,
      targets: ['kimi'],
      actions: [
        {
          kind: 'refresh',
          method: 'POST',
          path: '/api/quota/refresh/kimi',
          requiresInteractive: false,
        },
      ],
      reason:
        kimiStatus === 'disabled'
          ? `Kimi CLI not found. Install kimi to use /usage by default, or set ${KIMI_QUOTA_API_FALLBACK_ENABLED_ENV}=1 with ${KIMI_AUTH_TOKEN_ENV} to allow API fallback.`
          : (kimiCache.error ??
            kimiCache.note ??
            (isKimiQuotaApiFallbackEnabled(env)
              ? `Enabled. Uses Kimi CLI /usage by default; API fallback is allowed when ${KIMI_AUTH_TOKEN_ENV} is available.`
              : 'Enabled. Uses Kimi CLI /usage by default.')),
    },
    {
      id: 'antigravity-placeholder',
      sourceKind: 'placeholder',
      refreshMode: 'manual',
      enabled: false,
      status: 'disabled',
      targets: ['antigravity'],
      actions: [],
      reason: 'Antigravity official probe not implemented yet.',
    },
  ];
}

const KIMI_BILLING_URL = 'https://www.kimi.com/apiv2/kimi.gateway.billing.v1.BillingService/GetUsages';

interface KimiUsageResponse {
  usages: Array<{
    scope: string;
    detail: {
      limit: string;
      used?: string | null;
      remaining?: string | null;
      resetTime?: string | null;
    };
    limits?: Array<{
      window?: {
        duration?: number | null;
        timeUnit?: string | null;
      } | null;
      detail: {
        limit: string;
        used?: string | null;
        remaining?: string | null;
        resetTime?: string | null;
      };
    }> | null;
  }>;
}

function resolveKimiAuthToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[KIMI_AUTH_TOKEN_ENV]?.trim();
  if (raw) return raw;
  return null;
}

export interface KimiCliProbeOptions {
  cliCommand?: string;
  observedAtMs?: number;
  onObservedAt?: (observedAtMs: number) => void;
  sendDelayMs?: number;
  submitDelayMs?: number;
  startFallbackMs?: number;
  idleSettleMs?: number;
  probeTimeoutMs?: number;
  isolatedEnv?: boolean;
  spawnPty?: typeof pty.spawn;
}

export async function probeKimiQuotaViaCli(
  env: NodeJS.ProcessEnv = process.env,
  options?: KimiCliProbeOptions,
): Promise<CodexUsageItem[]> {
  if (kimiCliProbeOverrideForTests && !options?.spawnPty) {
    const sampledAt = options?.observedAtMs ?? Date.now();
    options?.onObservedAt?.(sampledAt);
    return kimiCliProbeOverrideForTests(env);
  }

  const kimiCommand = options?.cliCommand ?? resolveCliCommand('kimi');
  if (!kimiCommand) throw new Error('Kimi CLI not found in PATH');

  const spawnPty = options?.spawnPty ?? pty.spawn;
  const sendDelayMs = options?.sendDelayMs ?? 150;
  const submitDelayMs = options?.submitDelayMs ?? 200;
  const startFallbackMs = options?.startFallbackMs ?? 4_500;
  const idleSettleMs = options?.idleSettleMs ?? KIMI_CLI_IDLE_SETTLE_MS;
  const probeTimeoutMs = options?.probeTimeoutMs ?? KIMI_CLI_PROBE_TIMEOUT_MS;
  const childEnv: Record<string, string> = {};
  const rawEnv = options?.isolatedEnv ? env : { ...process.env, ...env };
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v === 'string') childEnv[k] = v;
  }

  return await new Promise<CodexUsageItem[]>((resolve, reject) => {
    let settled = false;
    let sentUsage = false;
    let submittedUsage = false;
    let enterTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let output = '';

    const proc = spawnPty(kimiCommand, [], {
      name: 'xterm-color',
      cols: 120,
      rows: 40,
      cwd: process.cwd(),
      env: childEnv,
    });

    const finish = (value: CodexUsageItem[] | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      if (enterTimer) clearTimeout(enterTimer);
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(timeoutTimer);
      try {
        proc.kill();
      } catch {
        // best effort
      }
      if (error) reject(error);
      else resolve(value ?? []);
    };

    const armIdleSettle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (hasUnclosedSynchronizedOutput(output)) return;
        if (!tryParse(false)) {
          finish(null, new Error('Kimi CLI /usage output did not contain quota data'));
        }
      }, idleSettleMs);
    };

    const tryParse = (requireComplete = false): boolean => {
      if (hasUnclosedSynchronizedOutput(output)) return false;
      const sampledAt = options?.observedAtMs ?? Date.now();
      const items = parseKimiCliUsageOutput(output, sampledAt);
      const pools = new Set(items.map((item) => item.poolId));
      const complete = pools.has('kimi-rate-limit') && pools.has('kimi-weekly');
      if (requireComplete ? complete : items.length >= 1) {
        options?.onObservedAt?.(sampledAt);
        finish(items);
        return true;
      }
      return false;
    };

    const sendUsage = () => {
      if (settled || sentUsage) return;
      sentUsage = true;
      enterTimer = setTimeout(() => {
        if (settled) return;
        try {
          proc.write('/usage');
          enterTimer = setTimeout(() => {
            if (settled) return;
            submittedUsage = true;
            try {
              proc.write('\r');
              armIdleSettle();
            } catch (error) {
              finish(null, error instanceof Error ? error : new Error(String(error)));
            }
          }, submitDelayMs);
        } catch (error) {
          finish(null, error instanceof Error ? error : new Error(String(error)));
        }
      }, sendDelayMs);
    };

    const startTimer = setTimeout(sendUsage, startFallbackMs);
    const timeoutTimer = setTimeout(() => {
      finish(null, new Error(`Kimi CLI quota probe timed out after ${Math.round(probeTimeoutMs / 1000)}s`));
    }, probeTimeoutMs);

    proc.onData((chunk) => {
      output += chunk;
      const cleaned = renderTerminalScreenRows(output)
        .map((r) => r.text)
        .join('\n');
      if (!sentUsage && (cleaned.includes('│ >') || /💫|weekly limit|5h limit|api usage/i.test(cleaned))) {
        sendUsage();
      }
      if (tryParse(true)) return;
      if (submittedUsage) {
        armIdleSettle();
      }
    });

    proc.onExit(() => {
      if (!tryParse(false)) {
        const message = hasUnclosedSynchronizedOutput(output)
          ? 'Kimi CLI exited with an unclosed synchronized output frame'
          : 'Kimi CLI exited before quota data was parsed';
        finish(null, new Error(message));
      }
    });
  });
}

function decodeKimiTokenContext(token: string): { deviceId?: string; sessionId?: string; trafficId?: string } | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    let payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (payload.length % 4 !== 0) payload += '=';
    const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as Record<string, unknown>;
    return {
      deviceId: typeof decoded.device_id === 'string' ? decoded.device_id : undefined,
      sessionId: typeof decoded.ssid === 'string' ? decoded.ssid : undefined,
      trafficId: typeof decoded.sub === 'string' ? decoded.sub : undefined,
    };
  } catch {
    return null;
  }
}

function parseKimiUsageValue(detail: { limit: string; used?: string | null; remaining?: string | null }): {
  limit: number;
  used: number;
  remaining: number | null;
} | null {
  const limit = Number.parseInt(detail.limit, 10);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const remaining = detail.remaining != null ? Number.parseInt(detail.remaining, 10) : null;
  const used =
    detail.used != null
      ? Number.parseInt(detail.used, 10)
      : Number.isFinite(remaining as number)
        ? Math.max(0, limit - (remaining as number))
        : 0;
  return {
    limit,
    used: Number.isFinite(used) ? used : 0,
    remaining: Number.isFinite(remaining as number) ? (remaining as number) : null,
  };
}

export function parseKimiOfficialUsageResponse(json: KimiUsageResponse): CodexUsageItem[] {
  const codingUsage = Array.isArray(json.usages) ? json.usages.find((item) => item.scope === 'FEATURE_CODING') : null;
  if (!codingUsage) return [];
  const items: CodexUsageItem[] = [];
  const weekly = parseKimiUsageValue(codingUsage.detail);
  if (weekly) {
    items.push({
      label: '每周使用限额',
      usedPercent: normalizePercent(Math.round((weekly.used / weekly.limit) * 10000) / 100),
      percentKind: 'used',
      poolId: 'kimi-weekly',
      ...(codingUsage.detail.resetTime ? { resetsAt: codingUsage.detail.resetTime } : {}),
      resetsText: `${weekly.used}/${weekly.limit} requests`,
    });
  }
  const rateLimit = Array.isArray(codingUsage.limits)
    ? codingUsage.limits.find((item) => item?.window?.duration === 5 && /hour/i.test(item?.window?.timeUnit ?? ''))
    : null;
  const rate = rateLimit ? parseKimiUsageValue(rateLimit.detail) : null;
  if (rate) {
    items.push({
      label: '5小时使用限额',
      usedPercent: normalizePercent(Math.round((rate.used / rate.limit) * 10000) / 100),
      percentKind: 'used',
      poolId: 'kimi-rate-limit',
      ...(rateLimit?.detail.resetTime ? { resetsAt: rateLimit.detail.resetTime } : {}),
      resetsText: `${rate.used}/${rate.limit} requests / 5h`,
    });
  }
  return items;
}

function normalizePercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function toUtilizationPercent(item: CodexUsageItem): number {
  const raw = item.percentKind === 'remaining' ? 100 - item.usedPercent : item.usedPercent;
  return normalizePercent(raw);
}

function pickPrimaryUsageItem(items: CodexUsageItem[]): CodexUsageItem | null {
  if (items.length === 0) return null;
  const sorted = [...items].sort((left, right) => {
    const utilizationDiff = toUtilizationPercent(right) - toUtilizationPercent(left);
    if (utilizationDiff !== 0) return utilizationDiff;
    const rank = (label: string): number => {
      if (/(weekly|每周)/i.test(label)) return 2;
      if (/(5\s*小时|5(?:\s|-)?hour)/i.test(label)) return 1;
      return 0;
    };
    return rank(right.label) - rank(left.label);
  });
  return sorted[0] ?? null;
}

function statusFromUtilization(utilization: number): QuotaSummaryPlatform['status'] {
  if (utilization >= 95) return 'error';
  if (utilization >= 80) return 'warn';
  return 'ok';
}

function buildCodexSummaryPlatform(): QuotaSummaryPlatform {
  if (codexCache.error) {
    return {
      id: 'codex',
      label: '缅因猫 (Codex + GPT-5.2)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'error',
      note: codexCache.error,
      lastChecked: codexCache.lastChecked,
    };
  }
  const primary = pickPrimaryUsageItem(codexCache.usageItems);
  if (!primary) {
    return {
      id: 'codex',
      label: '缅因猫 (Codex + GPT-5.2)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'pending',
      note: '暂无官方额度数据，请先手动获取。',
      lastChecked: codexCache.lastChecked,
    };
  }
  const utilization = toUtilizationPercent(primary);
  return {
    id: 'codex',
    label: '缅因猫 (Codex + GPT-5.2)',
    displayPercent: normalizePercent(primary.usedPercent),
    displayKind: primary.percentKind ?? 'used',
    utilizationPercent: utilization,
    status: statusFromUtilization(utilization),
    note: primary.resetsText ?? primary.resetsAt ?? primary.label,
    lastChecked: codexCache.lastChecked,
  };
}

function buildClaudeSummaryPlatform(): QuotaSummaryPlatform {
  if (claudeCache.error) {
    return {
      id: 'claude',
      label: '布偶猫 (Claude)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'error',
      note: claudeCache.error,
      lastChecked: claudeCache.lastChecked,
    };
  }
  const usageItems = claudeCache.usageItems ?? [];
  const primary = pickPrimaryUsageItem(usageItems);
  if (primary) {
    const utilization = toUtilizationPercent(primary);
    return {
      id: 'claude',
      label: '布偶猫 (Claude)',
      displayPercent: normalizePercent(primary.usedPercent),
      displayKind: primary.percentKind ?? 'used',
      utilizationPercent: utilization,
      status: statusFromUtilization(utilization),
      note: primary.resetsText ?? primary.resetsAt ?? primary.label,
      lastChecked: claudeCache.lastChecked,
    };
  }
  if (claudeCache.activeBlock) {
    return {
      id: 'claude',
      label: '布偶猫 (Claude)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'ok',
      note: 'CLI 活跃计费窗口已加载（无百分比摘要）。',
      lastChecked: claudeCache.lastChecked,
    };
  }
  return {
    id: 'claude',
    label: '布偶猫 (Claude)',
    displayPercent: null,
    displayKind: null,
    utilizationPercent: null,
    status: 'pending',
    note: '暂无 Claude 额度数据，请先手动获取。',
    lastChecked: claudeCache.lastChecked,
  };
}

function buildAntigravitySummaryPlatform(): QuotaSummaryPlatform {
  if (antigravityCache.error) {
    return {
      id: 'antigravity',
      label: '暹罗猫 (Antigravity)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'error',
      note: antigravityCache.error,
      lastChecked: antigravityCache.lastChecked,
    };
  }
  const primary = pickPrimaryUsageItem(antigravityCache.usageItems);
  if (!primary) {
    return {
      id: 'antigravity',
      label: '暹罗猫 (Antigravity)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'pending',
      note: '暹罗猫额度待获取。',
      lastChecked: antigravityCache.lastChecked,
    };
  }
  const utilization = toUtilizationPercent(primary);
  return {
    id: 'antigravity',
    label: '暹罗猫 (Antigravity)',
    displayPercent: normalizePercent(primary.usedPercent),
    displayKind: primary.percentKind ?? 'used',
    utilizationPercent: utilization,
    status: statusFromUtilization(utilization),
    note: primary.resetsText ?? primary.resetsAt ?? primary.label,
    lastChecked: antigravityCache.lastChecked,
  };
}

function buildKimiSummaryPlatform(): QuotaSummaryPlatform {
  if (kimiCache.error) {
    return {
      id: 'kimi',
      label: '梵花猫 (Kimi)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'error',
      note: kimiCache.error,
      lastChecked: kimiCache.lastChecked,
    };
  }
  if (kimiCache.status === 'unavailable') {
    return {
      id: 'kimi',
      label: '梵花猫 (Kimi)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'pending',
      note:
        kimiCache.note ??
        (isKimiQuotaApiFallbackEnabled(process.env)
          ? `暂无 Kimi CLI 额度数据；若 CLI 失败可按配置降级到 API。`
          : '暂无 Kimi CLI 额度数据，请点击刷新。'),
      lastChecked: kimiCache.lastChecked,
    };
  }
  const primary = pickPrimaryUsageItem(kimiCache.usageItems);
  if (!primary) {
    return {
      id: 'kimi',
      label: '梵花猫 (Kimi)',
      displayPercent: null,
      displayKind: null,
      utilizationPercent: null,
      status: 'pending',
      note: '暂无 Kimi 额度数据。',
      lastChecked: kimiCache.lastChecked,
    };
  }
  const utilization = toUtilizationPercent(primary);
  return {
    id: 'kimi',
    label: '梵花猫 (Kimi)',
    displayPercent: normalizePercent(primary.usedPercent),
    displayKind: primary.percentKind ?? 'used',
    utilizationPercent: utilization,
    status: statusFromUtilization(utilization),
    note: primary.resetsText ?? primary.resetsAt ?? primary.label,
    lastChecked: kimiCache.lastChecked,
  };
}

export function buildQuotaSummary(env: NodeJS.ProcessEnv = process.env): QuotaSummaryResponse {
  const probes = listQuotaProbeDescriptors(env);
  const officialProbe = probes.find((probe) => probe.id === 'official-browser');
  const claudeCliProbe = probes.find((probe) => probe.id === 'claude-cli');
  const codex = buildCodexSummaryPlatform();
  const claude = buildClaudeSummaryPlatform();
  const kimi = buildKimiSummaryPlatform();
  const antigravity = buildAntigravitySummaryPlatform();

  const utilizationValues = [
    codex.utilizationPercent,
    claude.utilizationPercent,
    kimi.utilizationPercent,
    antigravity.utilizationPercent,
  ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const maxUtilization = utilizationValues.length > 0 ? Math.max(...utilizationValues) : null;

  const reasons: string[] = [];
  let level: QuotaRiskLevel = 'ok';

  if (officialProbe?.status === 'disabled') {
    reasons.push('官方额度探针已禁用（止血模式）');
    level = 'warn';
  }

  if (officialProbe?.status === 'error') {
    reasons.push('官方额度探针运行异常，请检查 OAuth 凭据配置');
    level = 'high';
  }

  if (codex.status === 'error') {
    reasons.push(`缅因猫额度异常：${codex.note}`);
    level = 'high';
  }

  if (claude.status === 'error') {
    reasons.push(`布偶猫额度异常：${claude.note}`);
    level = 'high';
  }

  if (kimi.status === 'error') {
    reasons.push(`梵花猫额度异常：${kimi.note}`);
    level = 'high';
  }

  if (maxUtilization != null && maxUtilization >= 95) {
    reasons.push(`综合利用率达到 ${maxUtilization}%（高风险）`);
    level = 'high';
  } else if (maxUtilization != null && maxUtilization >= 80) {
    reasons.push(`综合利用率达到 ${maxUtilization}%（需关注）`);
    if (level !== 'high') level = 'warn';
  }

  return {
    fetchedAt: new Date().toISOString(),
    risk: {
      level,
      reasons,
      maxUtilization,
    },
    platforms: {
      codex,
      claude,
      kimi,
      antigravity,
    },
    probes: {
      official: {
        enabled: officialProbe?.enabled ?? false,
        status: officialProbe?.status ?? 'disabled',
        reason: officialProbe?.reason ?? 'official-browser probe unavailable',
      },
      claudeCli: {
        enabled: claudeCliProbe?.enabled ?? true,
        status: claudeCliProbe?.status ?? 'ok',
        reason: claudeCliProbe?.reason ?? 'claude-cli probe unavailable',
      },
      kimi: {
        enabled: probes.some((probe) => probe.id === 'kimi-cli' && probe.enabled),
        status: probes.find((probe) => probe.id === 'kimi-cli')?.status ?? getKimiProbeStatus(env),
        reason:
          probes.find((probe) => probe.id === 'kimi-cli')?.reason ??
          kimiCache.error ??
          kimiCache.note ??
          'Kimi CLI probe unavailable',
      },
    },
    actions: {
      refreshOfficialPath: '/api/quota/refresh/official',
      refreshClaudePath: '/api/quota/refresh/claude',
      refreshKimiPath: '/api/quota/refresh/kimi',
    },
  };
}

// ============================================================
// v3 OAuth API parsers (replaces browser page text parsing)
// ============================================================

interface ClaudeOAuthQuotaBucket {
  used_percent?: number;
  reset_at?: string;
}

interface ClaudeOAuthUsageResponse {
  five_hour?: ClaudeOAuthQuotaBucket;
  seven_day?: ClaudeOAuthQuotaBucket;
  seven_day_sonnet?: ClaudeOAuthQuotaBucket;
  seven_day_opus?: ClaudeOAuthQuotaBucket;
  extra_usage?: { used_cents?: number; limit_cents?: number };
}

export function parseClaudeOAuthUsageResponse(json: ClaudeOAuthUsageResponse): CodexUsageItem[] {
  const defs: Array<{ key: keyof ClaudeOAuthUsageResponse; label: string; poolId: string }> = [
    { key: 'five_hour', label: 'Session 5h', poolId: 'claude-session' },
    { key: 'seven_day', label: 'Weekly all models', poolId: 'claude-weekly-all' },
    { key: 'seven_day_sonnet', label: 'Weekly Sonnet', poolId: 'claude-weekly-sonnet' },
    { key: 'seven_day_opus', label: 'Weekly Opus', poolId: 'claude-weekly-opus' },
  ];
  const items: CodexUsageItem[] = [];
  for (const def of defs) {
    const bucket = json[def.key];
    if (!bucket || typeof bucket !== 'object' || !('used_percent' in bucket)) continue;
    const pct = (bucket as ClaudeOAuthQuotaBucket).used_percent;
    if (pct == null || typeof pct !== 'number') continue;
    items.push({
      label: def.label,
      usedPercent: Math.max(0, Math.min(100, pct)),
      percentKind: 'used',
      poolId: def.poolId,
      ...((bucket as ClaudeOAuthQuotaBucket).reset_at ? { resetsAt: (bucket as ClaudeOAuthQuotaBucket).reset_at } : {}),
    });
  }
  return items;
}

interface CodexWhamRateLimitWindow {
  used_percent?: number;
  limit_window_seconds?: number;
  reset_at?: string | number;
  label?: string;
}

interface CodexWhamUsageResponse {
  rate_limit?: {
    primary_window?: CodexWhamRateLimitWindow;
    secondary_window?: CodexWhamRateLimitWindow;
    spark_primary?: CodexWhamRateLimitWindow;
    spark_secondary?: CodexWhamRateLimitWindow;
    code_review?: CodexWhamRateLimitWindow;
  };
  credits_balance?: number;
}

type HeaderReader = Pick<Headers, 'get'> | Record<string, string | undefined> | null | undefined;

function codexWindowLabel(window: CodexWhamRateLimitWindow, fallbackLabel: string, prefix = ''): string {
  const explicitLabel = window.label?.trim();
  if (explicitLabel) return explicitLabel;

  const seconds = window.limit_window_seconds;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return fallbackLabel;
  if (seconds === 7 * 24 * 60 * 60) return `${prefix}每周使用限额`;
  if (seconds % (24 * 60 * 60) === 0) return `${prefix}${seconds / (24 * 60 * 60)}天使用限额`;
  if (seconds % (60 * 60) === 0) return `${prefix}${seconds / (60 * 60)}小时使用限额`;
  return fallbackLabel;
}

export function parseCodexWhamUsageResponse(json: CodexWhamUsageResponse, headers?: HeaderReader): CodexUsageItem[] {
  const items: CodexUsageItem[] = [];
  const rl = json.rate_limit;
  type BodySource = keyof NonNullable<typeof rl> | 'credits_balance';
  const parsedBodySources = new Set<BodySource>();

  const defs: Array<{ key: keyof NonNullable<typeof rl>; label: string; poolId: string; prefix?: string }> = [
    { key: 'primary_window', label: '5小时使用限额', poolId: 'codex-main' },
    { key: 'secondary_window', label: '每周使用限额', poolId: 'codex-main' },
    {
      key: 'spark_primary',
      label: 'GPT-5.3-Codex-Spark 5小时使用限额',
      poolId: 'codex-spark',
      prefix: 'GPT-5.3-Codex-Spark ',
    },
    {
      key: 'spark_secondary',
      label: 'GPT-5.3-Codex-Spark 每周使用限额',
      poolId: 'codex-spark',
      prefix: 'GPT-5.3-Codex-Spark ',
    },
    { key: 'code_review', label: '代码审查', poolId: 'codex-review' },
  ];

  if (rl) {
    for (const def of defs) {
      const window = rl[def.key];
      if (!window || typeof window !== 'object') continue;
      const pct = window.used_percent;
      if (pct == null || typeof pct !== 'number') continue;
      const resetsAt =
        normalizeCodexResetAt(window.reset_at) ??
        (def.key === 'primary_window'
          ? readCodexResetHeader(headers, 'x-codex-primary-reset-at')
          : def.key === 'secondary_window'
            ? readCodexResetHeader(headers, 'x-codex-secondary-reset-at')
            : undefined);
      parsedBodySources.add(def.key);
      items.push({
        label: codexWindowLabel(window, def.label, def.prefix),
        usedPercent: Math.max(0, Math.min(100, pct)),
        percentKind: 'used',
        poolId: def.poolId,
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }

  // Overflow credits
  if ('credits_balance' in json && typeof json.credits_balance === 'number') {
    parsedBodySources.add('credits_balance');
    items.push({
      label: '溢出额度',
      usedPercent: Math.max(0, Math.min(100, json.credits_balance)),
      percentKind: 'remaining',
      poolId: 'codex-overflow',
    });
  }

  const headerDefs: Array<{
    header: string;
    bodySource: BodySource;
    label: string;
    poolId: string;
    percentKind: 'used' | 'remaining';
    resetHeader?: string;
  }> = [
    {
      header: 'x-codex-primary-used-percent',
      bodySource: 'primary_window',
      label: '5小时使用限额',
      poolId: 'codex-main',
      percentKind: 'used',
      resetHeader: 'x-codex-primary-reset-at',
    },
    {
      header: 'x-codex-secondary-used-percent',
      bodySource: 'secondary_window',
      label: '每周使用限额',
      poolId: 'codex-main',
      percentKind: 'used',
      resetHeader: 'x-codex-secondary-reset-at',
    },
    {
      header: 'x-codex-credits-balance',
      bodySource: 'credits_balance',
      label: '溢出额度',
      poolId: 'codex-overflow',
      percentKind: 'remaining',
    },
  ];
  for (const def of headerDefs) {
    if (parsedBodySources.has(def.bodySource)) continue;
    const pct = readPercentHeader(headers, def.header);
    if (pct == null) continue;
    const resetsAt = def.resetHeader ? readCodexResetHeader(headers, def.resetHeader) : undefined;
    items.push({
      label: def.label,
      usedPercent: pct,
      percentKind: def.percentKind,
      poolId: def.poolId,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  return items;
}

function normalizeCodexResetAt(value: string | number | undefined): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Codex 0.159.0 rate_limits.rs uses Unix seconds for these two official reset headers. */
function readCodexResetHeader(headers: HeaderReader, name: string): string | undefined {
  if (!headers) return undefined;
  const value =
    'get' in headers && typeof headers.get === 'function'
      ? headers.get(name)
      : (headers as Record<string, string | undefined>)[name];
  if (!value?.trim() || !/^\d+$/.test(value.trim())) return undefined;
  return normalizeCodexResetAt(Number(value));
}

function readPercentHeader(headers: HeaderReader, name: string): number | undefined {
  if (!headers) return undefined;
  const maybeHeaders = headers as { get?: unknown };
  const raw =
    typeof maybeHeaders.get === 'function'
      ? (maybeHeaders.get as Headers['get'])(name)
      : ((headers as Record<string, string | undefined>)[name] ??
        (headers as Record<string, string | undefined>)[name.toLowerCase()]);
  if (raw == null || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, Math.min(100, parsed));
}

// ============================================================
// v3 OAuth refresh orchestrator
// ============================================================

function loadClaudeCredentials(envPath?: string): OAuthCredentials | null {
  const credPath = envPath || join(homedir(), '.claude', '.credentials.json');
  try {
    const raw = readFileSync(credPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed.claudeAiOauth?.accessToken && parsed.claudeAiOauth?.refreshToken) {
      return {
        accessToken: parsed.claudeAiOauth.accessToken,
        refreshToken: parsed.claudeAiOauth.refreshToken,
      };
    }
    // Fallback: flat structure
    if (parsed.accessToken && parsed.refreshToken) {
      return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
    }
    return null;
  } catch {
    return null;
  }
}

function readCodexCredentialsFile(credPath: string): CodexOAuthCredentials | null {
  try {
    const raw = readFileSync(credPath, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const tokens = asRecord(parsed.tokens);
    if (tokens) {
      const accessToken = readNonEmptyString(tokens.access_token);
      const refreshToken = readNonEmptyString(tokens.refresh_token);
      if (!accessToken || !refreshToken) return null;
      const accountId = readNonEmptyString(tokens.account_id);
      return { accessToken, refreshToken, ...(accountId ? { accountId } : {}) };
    }

    const accessToken = readNonEmptyString(parsed.accessToken);
    const refreshToken = readNonEmptyString(parsed.refreshToken);
    if (!accessToken || !refreshToken) return null;
    const accountId = readNonEmptyString(parsed.accountId);
    return { accessToken, refreshToken, ...(accountId ? { accountId } : {}) };
  } catch {
    return null;
  }
}

function codexQuotaCredentialsPath(explicitPath?: string, accountLaunch?: CodexAccountLaunchDescriptor) {
  if (accountLaunch) return join(accountLaunch.credentialHome, 'auth.json');
  if (explicitPath?.trim()) return resolve(explicitPath.trim());
  return join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'auth.json');
}

function selectedCodexQuotaCredentials(projectRoot: string) {
  // The operator-selected file is authoritative even when it is missing or unreadable.
  const explicitPath = process.env[CODEX_CREDENTIALS_PATH_ENV]?.trim();
  const account = explicitPath ? undefined : resolveForClient(projectRoot, 'openai', 'codex');
  const path = codexQuotaCredentialsPath(
    explicitPath ? resolve(projectRoot, explicitPath) : undefined,
    account ? resolveCodexAccountLaunch(account) : undefined,
  );
  const credentials = readCodexCredentialsFile(path);
  return credentials ? { path, credentials } : null;
}

function dashboardCodexQuotaReader(
  access: () => CodexQuotaAccess,
  projectRoot: string,
  selection: NonNullable<ReturnType<typeof selectedCodexQuotaCredentials>>,
) {
  const { path, credentials } = selection;
  const credentialVersion = quotaCredentialVersion(credentials.accessToken);
  const accountRevision = createHash('sha256')
    .update(JSON.stringify([path, credentials.accountId ?? credentialVersion]))
    .digest('hex');
  const assertCurrent = () => {
    const current = selectedCodexQuotaCredentials(projectRoot);
    if (
      current?.path !== path ||
      current.credentials.accountId !== credentials.accountId ||
      quotaCredentialVersion(current.credentials.accessToken) !== credentialVersion
    )
      throw new Error('Codex login changed while reading quota; retry');
  };
  return async () => {
    let status: number | undefined;
    try {
      return await readCodexQuotaViaAdapter({
        access: access(),
        account: { projectRoot, accountRef: 'codex', accountRevision, credentialVersion },
        assertCurrent,
        secrets: [
          credentials.accessToken,
          credentials.refreshToken,
          ...(credentials.accountId ? [credentials.accountId] : []),
        ],
        async read(signal) {
          const response = await readCodexWhamUsage(credentials, signal);
          status = response.status;
          return response;
        },
      });
    } catch (error) {
      assertCurrent();
      if (status === 401) throw new Error('API returned 401; refresh the Codex CLI login and retry');
      if (status !== undefined && (status < 200 || status >= 300)) throw new Error(`API returned ${status}`);
      if (status !== undefined) throw new Error('Codex Wham API returned no usage items');
      throw error;
    }
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export const loadCodexCredentialsForTests = (envPath?: string, accountLaunch?: CodexAccountLaunchDescriptor) =>
  readCodexCredentialsFile(codexQuotaCredentialsPath(envPath, accountLaunch));

const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const ANTHROPIC_TOKEN_REFRESH_URL = 'https://platform.claude.com/v1/oauth/token';
const ANTHROPIC_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

interface OAuthCredentials {
  accessToken: string;
  refreshToken: string;
}

interface CodexOAuthCredentials extends OAuthCredentials {
  accountId?: string;
}

type OfficialQuotaProvider = 'claude' | 'codex';

function reconcileClaudeErrors(current: ClaudeQuota): ClaudeQuota {
  const { error: _aggregateError, officialError, cliError, ...base } = current;
  const normalizedOfficialError = officialError?.trim() || undefined;
  const normalizedCliError = cliError?.trim() || undefined;
  const messages = [...new Set([normalizedOfficialError, normalizedCliError].filter(Boolean))] as string[];
  return {
    ...base,
    ...(normalizedOfficialError ? { officialError: normalizedOfficialError } : {}),
    ...(normalizedCliError ? { cliError: normalizedCliError } : {}),
    ...(messages.length > 0 ? { error: messages.join('; ') } : {}),
  };
}

export function mergeClaudeOfficialUsage(
  current: ClaudeQuota,
  usageItems: CodexUsageItem[],
  checkedAt: string,
): ClaudeQuota {
  return reconcileClaudeErrors({
    ...current,
    usageItems,
    officialError: undefined,
    lastChecked: checkedAt,
  });
}

export function mergeClaudeOfficialFailure(current: ClaudeQuota, message: string, checkedAt: string): ClaudeQuota {
  return reconcileClaudeErrors({
    ...current,
    officialError: message,
    lastChecked: checkedAt,
  });
}

export function mergeClaudeCliFailure(current: ClaudeQuota, message: string, checkedAt: string): ClaudeQuota {
  return reconcileClaudeErrors({
    ...current,
    cliError: message,
    lastChecked: checkedAt,
  });
}

function setRequestedOfficialCacheError(
  requestedProviders: ReadonlySet<OfficialQuotaProvider>,
  message: string,
  checkedAt: string,
): void {
  if (requestedProviders.has('codex')) {
    codexCache = { ...codexCache, error: message, lastChecked: checkedAt };
  }
  if (requestedProviders.has('claude')) {
    claudeCache = mergeClaudeOfficialFailure(claudeCache, message, checkedAt);
  }
}

function requestedCredentialHints(requestedProviders: ReadonlySet<OfficialQuotaProvider>): string {
  return [
    ...(requestedProviders.has('claude') ? ['Claude: ~/.claude/.credentials.json.'] : []),
    ...(requestedProviders.has('codex')
      ? [`Codex: ${CODEX_CREDENTIALS_PATH_ENV} or CODEX_HOME/auth.json or ~/.codex/auth.json.`]
      : []),
  ].join(' ');
}

function markMissingRequestedCredentials(
  requestedProviders: ReadonlySet<OfficialQuotaProvider>,
  credentials: Readonly<Record<OfficialQuotaProvider, OAuthCredentials | null>>,
  checkedAt: string,
): string[] {
  const errors: string[] = [];
  for (const provider of requestedProviders) {
    if (credentials[provider]) continue;
    const providerSet = new Set<OfficialQuotaProvider>([provider]);
    const providerLabel = provider === 'claude' ? 'Claude' : 'Codex';
    const message = `${providerLabel} official quota credentials not found. ${requestedCredentialHints(providerSet)}`;
    setRequestedOfficialCacheError(providerSet, message, checkedAt);
    errors.push(message);
  }
  return errors;
}

interface RefreshOAuthOptions {
  claudeCredentials: OAuthCredentials | null;
  codexCredentials: CodexOAuthCredentials | null;
  codexQuotaReader?: () => Promise<{ items: CodexUsageItem[]; observedAt: number }>;
  kimiAuthToken?: string | null;
  fetchLike?: typeof globalThis.fetch;
}

interface RefreshOAuthProviderResult {
  items: number;
  error?: string;
}

interface RefreshOAuthResult {
  claude?: RefreshOAuthProviderResult;
  codex?: RefreshOAuthProviderResult;
  kimi?: RefreshOAuthProviderResult;
  skipped?: string[];
}

async function refreshClaudeAccessToken(
  refreshUrl: string,
  clientId: string,
  refreshToken: string,
  fetchFn: typeof globalThis.fetch,
): Promise<string | null> {
  try {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
    });
    const response = await fetchFn(refreshUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: params.toString(),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { access_token?: string };
    return data.access_token ?? null;
  } catch {
    return null;
  }
}

class TokenExpiredError extends Error {
  constructor(status: number) {
    super(`API returned ${status}`);
    this.name = 'TokenExpiredError';
  }
}

async function fetchProviderUsage(
  url: string,
  accessToken: string,
  extraHeaders: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
): Promise<{ json: unknown; status: number; headers: Headers }> {
  const response = await fetchFn(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...extraHeaders,
    },
  });
  if (response.status === 401) {
    throw new TokenExpiredError(401);
  }
  if (!response.ok) {
    throw new Error(`API returned ${response.status}`);
  }
  const json = await response.json();
  return { json, status: response.status, headers: response.headers };
}

/** Compatibility helper for embedders that supply their own quota transport. */
async function readLegacyDashboardCodexQuota(credentials: CodexOAuthCredentials, fetcher = fetchCodexQuota) {
  const response = await readCodexWhamUsage(credentials, AbortSignal.timeout(8_000), fetcher);
  if (response.status === 401) {
    // Only official Codex may renew its rotating credentials.
    throw new Error('API returned 401; refresh the Codex CLI login and retry');
  }
  if (!response.ok) throw new Error(`API returned ${response.status}`);
  return {
    items: parseCodexWhamUsageResponse(
      (await response.json()) as Parameters<typeof parseCodexWhamUsageResponse>[0],
      response.headers,
    ),
    observedAt: Date.now(),
  };
}

export async function refreshOfficialQuotaViaOAuth(options: RefreshOAuthOptions): Promise<RefreshOAuthResult> {
  const fetchFn = options.fetchLike ?? globalThis.fetch.bind(globalThis);
  const result: RefreshOAuthResult = {};
  const skipped: string[] = [];

  const tasks: Array<Promise<void>> = [];

  if (options.claudeCredentials) {
    tasks.push(
      (async () => {
        const creds = options.claudeCredentials!;
        let token = creds.accessToken;
        try {
          let json: unknown;
          try {
            ({ json } = await fetchProviderUsage(ANTHROPIC_USAGE_URL, token, {}, fetchFn));
          } catch (err) {
            if (err instanceof TokenExpiredError) {
              const freshToken = await refreshClaudeAccessToken(
                ANTHROPIC_TOKEN_REFRESH_URL,
                ANTHROPIC_CLIENT_ID,
                creds.refreshToken,
                fetchFn,
              );
              if (freshToken) {
                token = freshToken;
                ({ json } = await fetchProviderUsage(ANTHROPIC_USAGE_URL, token, {}, fetchFn));
              } else {
                throw new Error('API returned 401; token refresh failed');
              }
            } else {
              throw err;
            }
          }
          const items = parseClaudeOAuthUsageResponse(json as Parameters<typeof parseClaudeOAuthUsageResponse>[0]);
          claudeCache = mergeClaudeOfficialUsage(claudeCache, items, new Date().toISOString());
          result.claude = { items: items.length };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const error = `Claude OAuth failed: ${message}`;
          claudeCache = mergeClaudeOfficialFailure(claudeCache, error, new Date().toISOString());
          result.claude = { items: 0, error };
        }
      })(),
    );
  } else {
    skipped.push('claude');
  }

  if (options.codexCredentials) {
    tasks.push(
      (async () => {
        const creds = options.codexCredentials!;
        try {
          const readings = options.codexQuotaReader
            ? await options.codexQuotaReader()
            : await readLegacyDashboardCodexQuota(creds, options.fetchLike);
          const { items, observedAt } = readings;

          if (items.length === 0) {
            throw new Error('Codex Wham API returned no usage items');
          }
          codexCache = {
            platform: 'codex',
            usageItems: items,
            lastChecked: new Date(observedAt).toISOString(),
          };
          result.codex = { items: items.length };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          codexCache = {
            ...codexCache,
            error: `Codex OAuth failed: ${message}`,
            lastChecked: new Date().toISOString(),
          };
          result.codex = { items: 0, error: `Codex OAuth failed: ${message}` };
        }
      })(),
    );
  } else {
    skipped.push('codex');
  }

  if (options.kimiAuthToken) {
    tasks.push(
      (async () => {
        const token = options.kimiAuthToken!;
        const tokenContext = decodeKimiTokenContext(token);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          Cookie: `kimi-auth=${token}`,
          Origin: 'https://www.kimi.com',
          Referer: 'https://www.kimi.com/code/console',
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
          'connect-protocol-version': '1',
          'x-language': 'en-US',
          'x-msh-platform': 'web',
        };
        if (tokenContext?.deviceId) headers['x-msh-device-id'] = tokenContext.deviceId;
        if (tokenContext?.sessionId) headers['x-msh-session-id'] = tokenContext.sessionId;
        if (tokenContext?.trafficId) headers['x-traffic-id'] = tokenContext.trafficId;
        try {
          const response = await fetchFn(KIMI_BILLING_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify({ scope: ['FEATURE_CODING'] }),
          });
          if (response.status === 401 || response.status === 403) {
            throw new Error(`Kimi auth failed: HTTP ${response.status}`);
          }
          if (!response.ok) {
            throw new Error(`Kimi billing API failed: HTTP ${response.status}`);
          }
          const json = (await response.json()) as KimiUsageResponse;
          const items = parseKimiOfficialUsageResponse(json);
          if (items.length === 0) {
            throw new Error('Kimi billing API returned no FEATURE_CODING usage windows');
          }
          kimiCache = {
            platform: 'kimi',
            usageItems: items,
            lastChecked: new Date().toISOString(),
            status: 'ok',
            note: '来自 Kimi 官方额度接口（每周 + 5 小时窗口）。',
          };
          result.kimi = { items: items.length };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          kimiCache = {
            platform: 'kimi',
            usageItems: [],
            error: message,
            lastChecked: new Date().toISOString(),
            status: 'unavailable',
            note: message,
          };
          result.kimi = { items: 0, error: message };
        }
      })(),
    );
  } else {
    skipped.push('kimi');
  }

  await Promise.all(tasks);
  if (skipped.length > 0) result.skipped = skipped;
  return result;
}

export async function refreshKimiQuota(options?: {
  env?: NodeJS.ProcessEnv;
  fetchLike?: typeof globalThis.fetch;
}): Promise<{ source: 'cli' | 'api'; items: number; fallbackUsed: boolean; error?: string }> {
  const env = options?.env ?? process.env;
  const checkedAt = new Date().toISOString();
  try {
    const items = await probeKimiQuotaViaCli(env);
    kimiCache = {
      platform: 'kimi',
      usageItems: items,
      lastChecked: checkedAt,
      status: 'ok',
      note: '来自 Kimi CLI /usage。',
    };
    return { source: 'cli', items: items.length, fallbackUsed: false };
  } catch (cliError) {
    const cliMessage = cliError instanceof Error ? cliError.message : String(cliError);
    const fallbackEnabled = isKimiQuotaApiFallbackEnabled(env);
    const kimiAuthToken = resolveKimiAuthToken(env);
    if (fallbackEnabled && kimiAuthToken) {
      const apiResult = await refreshOfficialQuotaViaOAuth({
        claudeCredentials: null,
        codexCredentials: null,
        kimiAuthToken,
        fetchLike: options?.fetchLike,
      });
      if ((apiResult.kimi?.items ?? 0) > 0 && !apiResult.kimi?.error) {
        kimiCache = {
          ...kimiCache,
          error: undefined,
          lastChecked: checkedAt,
          note: 'Kimi CLI /usage 失败，已按配置降级到 Kimi API。',
        };
        return { source: 'api', items: apiResult.kimi?.items ?? 0, fallbackUsed: true };
      }
      const apiMessage = apiResult.kimi?.error ?? `Kimi API fallback failed after CLI error: ${cliMessage}`;
      const message = `Kimi CLI /usage failed: ${cliMessage}; API fallback failed: ${apiMessage}`;
      kimiCache = {
        platform: 'kimi',
        usageItems: [],
        error: message,
        lastChecked: checkedAt,
        status: 'unavailable',
        note: message,
      };
      return { source: 'api', items: 0, fallbackUsed: true, error: message };
    }

    const fallbackHint = fallbackEnabled
      ? `API fallback is enabled but ${KIMI_AUTH_TOKEN_ENV} is missing.`
      : `API fallback is disabled. Set ${KIMI_QUOTA_API_FALLBACK_ENABLED_ENV}=1 and ${KIMI_AUTH_TOKEN_ENV} to allow fallback.`;
    const message = `Kimi CLI /usage failed: ${cliMessage}. ${fallbackHint}`;
    kimiCache = {
      platform: 'kimi',
      usageItems: [],
      error: message,
      lastChecked: checkedAt,
      status: 'unavailable',
      note: message,
    };
    return { source: 'cli', items: 0, fallbackUsed: false, error: message };
  }
}

export function mergeClaudeCliUsage(
  current: ClaudeQuota,
  blocks: CcusageBillingBlock[],
  checkedAt: string,
): ClaudeQuota {
  const activeBlock = blocks.find((block) => block.isActive) ?? null;
  return reconcileClaudeErrors({
    ...current,
    platform: 'claude',
    activeBlock,
    recentBlocks: blocks.slice(-5),
    cliError: undefined,
    lastChecked: checkedAt,
  });
}

// --- Route ---

export interface QuotaRoutesOptions {
  routingQuotaObserver?: RoutingQuotaSnapshotObserver;
  routingOwnerId?: string;
  codexQuotaAccess?: () => CodexQuotaAccess;
}

function sanitizedRoutingQuotaItems(items: readonly CodexUsageItem[]) {
  return items.map((item) => {
    const resetAt = item.resetsAt ? Date.parse(item.resetsAt) : Number.NaN;
    return {
      ...(item.poolId ? { poolId: item.poolId } : {}),
      usedPercent: item.usedPercent,
      ...(item.percentKind ? { percentKind: item.percentKind } : {}),
      ...(Number.isFinite(resetAt) && resetAt >= 0 ? { resetsAt: resetAt } : {}),
    };
  });
}

export async function quotaRoutes(app: FastifyInstance, options: QuotaRoutesOptions = {}): Promise<void> {
  const observeCanonicalRefresh = async (
    providerId: string,
    items: readonly CodexUsageItem[],
    checkedAt: string | null,
  ): Promise<void> => {
    if (!options.routingQuotaObserver || !options.routingOwnerId || !checkedAt || items.length === 0) return;
    const observedAt = Date.parse(checkedAt);
    if (!Number.isFinite(observedAt) || observedAt < 0) return;
    const routingItems = sanitizedRoutingQuotaItems(items);
    const observationDigest = createHash('sha256')
      .update(JSON.stringify({ providerId, observedAt, items: routingItems }))
      .digest('hex')
      .slice(0, 32);
    try {
      await options.routingQuotaObserver.observeSnapshot({
        v: 1,
        kind: 'quota_snapshot',
        ownerId: options.routingOwnerId,
        observationId: `quota-refresh:${observationDigest}`,
        observedAt,
        evidenceRef: `quota-cache:${providerId}:${observedAt}`,
        providerId,
        items: routingItems,
      });
    } catch {
      app.log.warn({ providerId }, 'F293 routing quota observation failed after canonical refresh');
    }
  };

  app.get('/api/quota/probes', async () => {
    return {
      probes: listQuotaProbeDescriptors(),
      fetchedAt: new Date().toISOString(),
    };
  });

  // GET: return all cached quota
  app.get('/api/quota', async () => {
    const response: QuotaResponse = {
      claude: claudeCache,
      codex: codexCache,
      gemini: geminiCache,
      kimi: kimiCache,
      antigravity: antigravityCache,
      fetchedAt: new Date().toISOString(),
    };
    return response;
  });

  // GET: compact summary for menu bar / widget clients
  app.get('/api/quota/summary', async () => {
    return buildQuotaSummary();
  });

  // POST: refresh Kimi quota (CLI by default, API fallback only when explicitly enabled)
  app.post('/api/quota/refresh/kimi', async (_request, reply) => {
    const result = await refreshKimiQuota();
    if (result.error) {
      return reply.status(502).send({ error: result.error });
    }
    await observeCanonicalRefresh('kimi', kimiCache.usageItems, kimiCache.lastChecked);
    return { kimi: kimiCache, source: result.source, fallbackUsed: result.fallbackUsed };
  });

  // POST: refresh Claude quota via ccusage CLI
  app.post('/api/quota/refresh/claude', async () => {
    const checkedAt = new Date().toISOString();
    try {
      const { stdout } = await execFileAsync('npx', ['ccusage', 'blocks', '--json'], { timeout: 30_000 });
      const parsed = JSON.parse(stdout) as { blocks: CcusageBillingBlock[] };
      const blocks = parsed.blocks.filter((b) => !b.isGap);
      claudeCache = mergeClaudeCliUsage(claudeCache, blocks, checkedAt);
    } catch (err) {
      const message = `ccusage failed: ${err instanceof Error ? err.message : String(err)}`;
      claudeCache = mergeClaudeCliFailure(claudeCache, message, checkedAt);
    }
    return { claude: claudeCache };
  });

  // POST: refresh official quota via OAuth APIs (v3, ClaudeBar-compatible)
  app.post('/api/quota/refresh/official', async (request, reply) => {
    const parsedRequest = z
      .object({
        interactive: z.boolean().optional(),
        providers: z
          .array(z.enum(['claude', 'codex']))
          .min(1)
          .optional(),
      })
      .safeParse(request.body ?? {});
    if (!parsedRequest.success) {
      return reply.status(400).send({ error: 'Invalid official quota refresh request' });
    }
    const requestedProviders = new Set<OfficialQuotaProvider>(parsedRequest.data.providers ?? ['claude', 'codex']);

    if (!isTruthyFlag(process.env[OFFICIAL_REFRESH_ENABLED_ENV])) {
      const message = `Official quota refresh is temporarily disabled. Set ${OFFICIAL_REFRESH_ENABLED_ENV}=1 to enable it.`;
      const checkedAt = new Date().toISOString();
      setRequestedOfficialCacheError(requestedProviders, message, checkedAt);
      return reply.status(503).send({ error: message });
    }

    // Load only credentials represented by the caller's configured subscription
    // accounts. Omitted providers are intentionally not probed and cannot create
    // unrelated errors in the quota board.
    const claudeCredentials = requestedProviders.has('claude')
      ? loadClaudeCredentials(process.env[CLAUDE_CREDENTIALS_PATH_ENV])
      : null;
    const projectRoot = process.cwd();
    const codexSelection = requestedProviders.has('codex') ? selectedCodexQuotaCredentials(projectRoot) : null;
    const codexCredentials = codexSelection?.credentials ?? null;
    if (!claudeCredentials && !codexCredentials) {
      const message = `No official quota credentials found for requested providers. ${requestedCredentialHints(requestedProviders)}`;
      const checkedAt = new Date().toISOString();
      setRequestedOfficialCacheError(requestedProviders, message, checkedAt);
      return reply.status(400).send({ error: message });
    }

    const missingCredentialErrors = markMissingRequestedCredentials(
      requestedProviders,
      { claude: claudeCredentials, codex: codexCredentials },
      new Date().toISOString(),
    );

    const result = await refreshOfficialQuotaViaOAuth({
      claudeCredentials,
      codexCredentials,
      ...(codexSelection && options.codexQuotaAccess
        ? { codexQuotaReader: dashboardCodexQuotaReader(options.codexQuotaAccess, projectRoot, codexSelection) }
        : {}),
    });
    if ((result.claude?.items ?? 0) > 0) {
      await observeCanonicalRefresh('claude', claudeCache.usageItems ?? [], claudeCache.lastChecked);
    }
    if ((result.codex?.items ?? 0) > 0) {
      await observeCanonicalRefresh('codex', codexCache.usageItems, codexCache.lastChecked);
    }
    const errors = [...missingCredentialErrors, result.claude?.error, result.codex?.error].filter(
      (error): error is string => Boolean(error),
    );
    const skippedRequestedProviders = (result.skipped ?? []).filter(
      (provider): provider is OfficialQuotaProvider =>
        (provider === 'claude' || provider === 'codex') && requestedProviders.has(provider),
    );
    if (errors.length > 0 && (result.claude?.items ?? 0) === 0 && (result.codex?.items ?? 0) === 0) {
      return reply.status(502).send({ error: errors.join('; ') });
    }
    return {
      ok: true,
      claudeItems: result.claude?.items ?? 0,
      codexItems: result.codex?.items ?? 0,
      ...(errors.length > 0 ? { warnings: errors } : {}),
      ...(skippedRequestedProviders.length > 0 ? { skipped: skippedRequestedProviders } : {}),
    };
  });

  // PATCH: receive Codex usage data OR scrape failure
  const codexSuccessSchema = z.object({
    usageItems: z
      .array(
        z.object({
          label: z.string().min(1),
          usedPercent: z.number().min(0).max(100),
          percentKind: z.enum(['used', 'remaining']).optional(),
          poolId: z.string().optional(),
          resetsAt: z.string().optional(),
        }),
      )
      .min(1),
    pageText: z.string().optional(),
  });
  const codexErrorSchema = z.object({
    error: z.string().min(1),
  });
  const codexPatchSchema = z.union([codexSuccessSchema, codexErrorSchema]);

  app.patch('/api/quota/codex', async (request, reply) => {
    const parsed = codexPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Invalid codex usage payload',
        details: parsed.error.flatten().fieldErrors,
      });
    }
    if ('error' in parsed.data) {
      codexCache = {
        platform: 'codex',
        usageItems: [],
        error: parsed.data.error,
        lastChecked: new Date().toISOString(),
      };
    } else {
      codexCache = {
        platform: 'codex',
        usageItems: parsed.data.usageItems.map((item) => ({
          label: item.label,
          usedPercent: item.usedPercent,
          ...(item.percentKind != null && { percentKind: item.percentKind }),
          ...(item.poolId != null && { poolId: item.poolId }),
          ...(item.resetsAt != null && { resetsAt: item.resetsAt }),
        })),
        lastChecked: new Date().toISOString(),
      };
    }
    return { codex: codexCache };
  });

  // PATCH: receive Gemini usage data OR error
  const geminiPatchSchema = z.union([codexSuccessSchema, codexErrorSchema]);

  app.patch('/api/quota/gemini', async (request, reply) => {
    const parsed = geminiPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Invalid gemini usage payload',
        details: parsed.error.flatten().fieldErrors,
      });
    }
    if ('error' in parsed.data) {
      geminiCache = {
        platform: 'gemini',
        usageItems: [],
        error: parsed.data.error,
        lastChecked: new Date().toISOString(),
      };
    } else {
      geminiCache = {
        platform: 'gemini',
        usageItems: parsed.data.usageItems.map((item) => ({
          label: item.label,
          usedPercent: item.usedPercent,
          ...(item.percentKind != null && { percentKind: item.percentKind }),
          ...(item.poolId != null && { poolId: item.poolId }),
          ...(item.resetsAt != null && { resetsAt: item.resetsAt }),
        })),
        lastChecked: new Date().toISOString(),
      };
    }
    return { gemini: geminiCache };
  });

  // PATCH: receive Antigravity usage data OR error
  const antigravityPatchSchema = z.union([codexSuccessSchema, codexErrorSchema]);

  app.patch('/api/quota/antigravity', async (request, reply) => {
    const parsed = antigravityPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Invalid antigravity usage payload',
        details: parsed.error.flatten().fieldErrors,
      });
    }
    if ('error' in parsed.data) {
      antigravityCache = {
        platform: 'antigravity',
        usageItems: [],
        error: parsed.data.error,
        lastChecked: new Date().toISOString(),
      };
    } else {
      antigravityCache = {
        platform: 'antigravity',
        usageItems: parsed.data.usageItems.map((item) => ({
          label: item.label,
          usedPercent: item.usedPercent,
          ...(item.percentKind != null && { percentKind: item.percentKind }),
          ...(item.poolId != null && { poolId: item.poolId }),
          ...(item.resetsAt != null && { resetsAt: item.resetsAt }),
        })),
        lastChecked: new Date().toISOString(),
      };
    }
    return { antigravity: antigravityCache };
  });
}
