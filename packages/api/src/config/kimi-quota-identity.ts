import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, resolve, sep } from 'node:path';
import type { ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { parse } from 'smol-toml';
import { prepareAcpProcessEnv } from '../domains/cats/services/agents/providers/acp/acp-spawn-env.js';
import { resolveKimiRuntimePaths } from '../utils/kimi-cli-runtime.js';
import { resolveByAccountRef } from './account-resolver.js';

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_CREDENTIAL_BYTES = 262_144;
export const KIMI_CODE_PROVIDER_NAME = 'managed:kimi-code';
const KIMI_CODE_OAUTH_KEY = 'oauth/kimi-code';
const KIMI_CODE_SCOPED_OAUTH_KEY_PREFIX = 'oauth/kimi-code-env-';
const DEFAULT_KIMI_CODE_BASE_URL = 'https://api.kimi.com/coding/v1';
const DEFAULT_KIMI_OAUTH_HOST = 'https://auth.kimi.com';

const ALLOWED_LAUNCH_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'PATH',
  'LANG',
  'LC_ALL',
  'TERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'KIMI_CODE_HOME',
  'KIMI_CODE_BASE_URL',
  'KIMI_CODE_OAUTH_HOST',
  'KIMI_OAUTH_HOST',
] as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const JWT_PRINCIPAL_KEYS = ['sub', 'user_id', 'uid', 'account_id'] as const;

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) return null;
  if (!JWT_SEGMENT_RE.test(headerPart) || !JWT_SEGMENT_RE.test(payloadPart)) return null;
  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as unknown;
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as unknown;
    if (!header || typeof header !== 'object' || Array.isArray(header)) return null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractJwtPrincipal(token: string): Record<string, string> | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  const principal: Record<string, string> = {};
  let hasSubject = false;
  for (const key of JWT_PRINCIPAL_KEYS) {
    const val = nonEmptyString(payload[key]);
    if (val) {
      principal[key] = val;
      hasSubject = true;
    }
  }
  if (!hasSubject) return null;
  const iss = nonEmptyString(payload.iss);
  return iss ? { iss, ...principal } : principal;
}

/**
 * Derive a stable, secret-free identity digest from Kimi CLI's canonical JSON credential file.
 * Excludes volatile/optional response fields (expires_at, expires_in, scope, token_type).
 * Fails closed on empty/non-JSON files or revoked tombstones (access_token: "").
 */
function digestCredentialPayload(rawText: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  const record = asRecord(parsed);
  const accessToken = nonEmptyString(record.access_token);
  if (!accessToken) {
    // Reject official revoked tombstones (access_token: "") and incomplete credentials.
    return undefined;
  }

  const refreshToken = nonEmptyString(record.refresh_token);
  const jwtPrincipal = extractJwtPrincipal(accessToken) ?? (refreshToken ? extractJwtPrincipal(refreshToken) : null);
  if (jwtPrincipal) {
    return sha256Hex(`jwt_principal:${JSON.stringify(jwtPrincipal)}`);
  }

  // Matches AGY's grant digest pattern: stable across access_token refresh when refresh_token is unchanged.
  return sha256Hex(`oauth_grant:${refreshToken ?? accessToken}`);
}

/**
 * Mirror Kimi CLI 2.7.2 resolveKimiTokenStorageName + FileTokenStorage.pathFor:
 * only `<shareDir>/credentials/<storageName>.json` is authoritative.
 */
function resolveKimiCanonicalCredentialPath(shareDir: string, oauthKey: string): string | undefined {
  const key = oauthKey.trim();
  if (!key) return undefined;
  let storageName: string;
  if (key === 'kimi-code' || key === 'oauth/kimi-code') {
    storageName = 'kimi-code';
  } else if (key.startsWith('oauth/') && key.length > 'oauth/'.length) {
    storageName = key.slice('oauth/'.length);
  } else if (!key.includes('/') && !key.startsWith('.')) {
    storageName = key;
  } else {
    return undefined;
  }
  const safe = basename(storageName);
  if (!safe || safe !== storageName || safe.startsWith('.')) return undefined;
  return join(shareDir, 'credentials', `${safe}.json`);
}

function hashCredentialFileIfSafe(shareDir: string, candidatePath: string): string | undefined {
  try {
    const resolved = resolve(candidatePath);
    const prefix = shareDir.endsWith(sep) ? shareDir : `${shareDir}${sep}`;
    if (!resolved.startsWith(prefix)) return undefined;
    if (!existsSync(resolved)) return undefined;
    const realCandidate = realpathSync(resolved);
    if (!realCandidate.startsWith(prefix)) return undefined;
    const st = statSync(realCandidate);
    if (!st.isFile() || st.size === 0 || st.size > MAX_CREDENTIAL_BYTES) return undefined;
    return digestCredentialPayload(readFileSync(realCandidate, 'utf8'));
  } catch {
    return undefined;
  }
}

function nonEmptyRawString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readKimiEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return env[key];
  const upper = key.toUpperCase();
  for (const [entryKey, value] of Object.entries(env)) {
    if (entryKey.toUpperCase() === upper) return value;
  }
  return undefined;
}

export function mergeKimiEnvLayers(
  platform: NodeJS.Platform,
  ...layers: ReadonlyArray<Readonly<Record<string, string | undefined>> | undefined>
): Record<string, string> {
  const merged: Record<string, string> = {};
  const canonicalKeys = platform === 'win32' ? new Map<string, string>() : undefined;
  for (const layer of layers) {
    if (!layer) continue;
    for (const [rawKey, value] of Object.entries(layer)) {
      if (typeof value !== 'string') continue;
      if (canonicalKeys) {
        const upper = rawKey.toUpperCase();
        const prevKey = canonicalKeys.get(upper);
        if (prevKey && prevKey !== rawKey) delete merged[prevKey];
        canonicalKeys.set(upper, rawKey);
      }
      merged[rawKey] = value;
    }
  }
  return merged;
}

function isAbsoluteKimiPath(candidate: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return posix.isAbsolute(candidate);
  if (process.platform === 'win32') {
    // On real Windows, leading `/` or `\` without a drive letter is drive-relative and depends on cwd's drive.
    return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(candidate);
  }
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/.test(candidate);
}

export function resolveKimiLaunchPathsFromEnv(
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  baseDir?: string,
): { shareDir: string; configPath: string } | null {
  const kimiCodeHome = readKimiEnvValue(effectiveEnv, 'KIMI_CODE_HOME', platform);
  const nativeHome =
    platform === 'win32'
      ? readKimiEnvValue(effectiveEnv, 'USERPROFILE', platform) ||
        readKimiEnvValue(effectiveEnv, 'HOME', platform) ||
        homedir()
      : readKimiEnvValue(effectiveEnv, 'HOME', platform) || homedir();
  const rawShareDir = kimiCodeHome || join(nativeHome, '.kimi-code');
  let resolvedRaw: string;
  if (isAbsoluteKimiPath(rawShareDir, platform)) {
    resolvedRaw = resolve(rawShareDir);
  } else {
    if (!baseDir || !isAbsoluteKimiPath(baseDir, platform)) return null;
    resolvedRaw = resolve(baseDir, rawShareDir);
  }
  const shareDir = existsSync(resolvedRaw) ? realpathSync(resolvedRaw) : resolvedRaw;
  const configPath = resolveKimiRuntimePaths({ KIMI_CODE_HOME: shareDir }, nativeHome).configPath;
  return { shareDir, configPath };
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function normalizeOAuthHost(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/**
 * Mirror Kimi CLI 2.7.2 resolveKimiCodeOAuthKey + resolveKimiCodeRuntimeAuth:
 * `/usage` only queries `managed:kimi-code` and binds its credential file to the
 * effective (oauthHost, baseUrl) pair rather than blindly trusting configured oauth.key.
 * Note: CLI strips only trailing `/` on baseUrl (preserving leading/trailing whitespace),
 * while trimming whitespace and trailing `/` on oauthHost.
 */
function resolveEffectiveManagedKimiAuth(
  provider: Record<string, unknown>,
  launchEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): { key: string; baseUrl: string; oauthHost: string } | undefined {
  const oauth = asRecord(provider.oauth);
  if (
    provider.type !== 'kimi' ||
    oauth.storage !== 'file' ||
    !nonEmptyString(oauth.key) ||
    nonEmptyString(provider.api_key) ||
    provider.api_key_env !== undefined
  ) {
    return undefined;
  }

  const envBaseUrl = nonEmptyRawString(readKimiEnvValue(launchEnv, 'KIMI_CODE_BASE_URL', platform));
  const envOAuthHost =
    nonEmptyRawString(readKimiEnvValue(launchEnv, 'KIMI_CODE_OAUTH_HOST', platform)) ??
    nonEmptyRawString(readKimiEnvValue(launchEnv, 'KIMI_OAUTH_HOST', platform));
  const hasEnvOverride = envBaseUrl !== undefined || envOAuthHost !== undefined;
  const configuredBaseUrl = nonEmptyRawString(provider.base_url) ?? nonEmptyRawString(provider.baseUrl);
  const configuredOAuthHost = nonEmptyRawString(oauth.oauth_host) ?? nonEmptyRawString(oauth.oauthHost);

  const rawBaseUrl = envBaseUrl !== undefined ? normalizeBaseUrl(envBaseUrl) : configuredBaseUrl;
  const baseUrl = normalizeBaseUrl(rawBaseUrl ?? DEFAULT_KIMI_CODE_BASE_URL);
  const oauthHost = normalizeOAuthHost(
    (hasEnvOverride ? envOAuthHost : configuredOAuthHost) ?? DEFAULT_KIMI_OAUTH_HOST,
  );
  const key =
    oauthHost === DEFAULT_KIMI_OAUTH_HOST && baseUrl === DEFAULT_KIMI_CODE_BASE_URL
      ? KIMI_CODE_OAUTH_KEY
      : `${KIMI_CODE_SCOPED_OAUTH_KEY_PREFIX}${sha256Hex(JSON.stringify({ oauthHost, baseUrl })).slice(0, 16)}`;

  return { key, baseUrl, oauthHost };
}

export function inspectKimiOAuthCredentialVersion(
  shareDir: string,
  configPath: string,
  launchEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  try {
    if (!existsSync(configPath)) return undefined;
    const st = statSync(configPath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return undefined;
    const configText = readFileSync(configPath, 'utf8');
    if (Buffer.byteLength(configText) > MAX_CONFIG_BYTES) return undefined;
    const parsed = parse(configText);
    const providers = asRecord(parsed.providers);
    const managedProvider = asRecord(providers[KIMI_CODE_PROVIDER_NAME]);
    const effective = resolveEffectiveManagedKimiAuth(managedProvider, launchEnv, platform);
    if (!effective) return undefined;

    const canonicalPath = resolveKimiCanonicalCredentialPath(shareDir, effective.key);
    if (!canonicalPath) return undefined;
    const credDigest = hashCredentialFileIfSafe(shareDir, canonicalPath);
    if (!credDigest) return undefined;

    return sha256Hex(
      JSON.stringify({
        shareDir,
        providerId: KIMI_CODE_PROVIDER_NAME,
        key: effective.key,
        credDigest,
        baseUrl: effective.baseUrl,
        oauthHost: effective.oauthHost,
      }),
    );
  } catch {
    return undefined;
  }
}

export interface KimiQuotaExecutionOwner {
  readonly snapshot: ExecutionAccountSnapshot;
  readonly shareDir: string;
  readonly configPath: string;
  readonly launchEnv: Readonly<Record<string, string>>;
  readonly accountEnv: Readonly<Record<string, string>>;
}

/**
 * Resolve an account-scoped Kimi OAuth execution owner and isolated CLI launch env.
 * Never returns or persists secret credential contents.
 */
export function resolveKimiQuotaExecutionOwner(
  projectRoot: string,
  accountRef: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): KimiQuotaExecutionOwner | null {
  const profile = resolveByAccountRef(projectRoot, accountRef);
  if (!profile || profile.client !== 'kimi' || profile.authType !== 'oauth' || profile.baseUrl) {
    return null;
  }

  let accountEnv: Record<string, string>;
  try {
    accountEnv = prepareAcpProcessEnv({ clientId: 'kimi', account: profile }) ?? {};
  } catch {
    return null;
  }
  if (Object.keys(accountEnv).some((key) => /(?:API_KEY|TOKEN|^KIMI_MODEL_|^NODE_OPTIONS$|^NODE_PATH$)/.test(key))) {
    return null;
  }

  const launchEnv: Record<string, string> = {};
  for (const key of ALLOWED_LAUNCH_ENV_KEYS) {
    const value = readKimiEnvValue(accountEnv, key, platform) ?? readKimiEnvValue(hostEnv, key, platform);
    if (typeof value === 'string' && value.length > 0) {
      launchEnv[key] = value;
    }
  }
  if (!readKimiEnvValue(launchEnv, 'HOME', platform)) {
    launchEnv.HOME = readKimiEnvValue(hostEnv, 'HOME', platform) || homedir();
  }
  const launchPaths = resolveKimiLaunchPathsFromEnv(launchEnv, platform, process.cwd());
  if (!launchPaths) return null;
  const { shareDir, configPath } = launchPaths;
  launchEnv.KIMI_CODE_HOME = shareDir;

  const credentialVersion = inspectKimiOAuthCredentialVersion(shareDir, configPath, launchEnv, platform);
  const accountRevision = createHash('sha256')
    .update(
      JSON.stringify({
        id: profile.id,
        authType: profile.authType,
        baseUrl: profile.baseUrl ?? null,
        envVars: profile.envVars ?? null,
        shareDir,
        credentialVersion: credentialVersion ?? null,
      }),
    )
    .digest('hex');

  const snapshot: ExecutionAccountSnapshot = Object.freeze({
    accountRef: profile.id,
    displayName: profile.displayName ?? profile.id,
    authType: profile.authType,
    accountRevision,
    ...(credentialVersion ? { credentialVersion } : {}),
  });

  return Object.freeze({
    snapshot,
    shareDir,
    configPath,
    launchEnv: Object.freeze(launchEnv),
    accountEnv: Object.freeze({ ...accountEnv }),
  });
}
