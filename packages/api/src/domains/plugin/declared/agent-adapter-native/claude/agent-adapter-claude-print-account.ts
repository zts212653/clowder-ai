import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { ExecutionAccountSnapshot } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { INVOCATION_TRANSPORT_ENV_KEYS } from '../../../../../config/capabilities/plugin-mcp-environment.js';
import {
  ANTHROPIC_PROFILE_MODE_KEY,
  buildClaudeEnvOverrides,
  SUBSCRIPTION_MODE_DENY_KEYS,
} from '../../../../../config/claude-cli-launch.js';
import {
  applyClaudeTokenAccountEnv,
  assertClaudeAdapterAccount,
  claudeExecutionAccountSnapshot,
} from '../../../../../config/claude-token-account.js';
import {
  claudeSettingSources,
  composeClaudeTokenSettingsDocument,
} from '../../../../../config/claude-token-settings.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import type { AgentServiceOptions } from '../../../../cats/services/types.js';

export function readClaudePrintAccount({
  account,
  projectRoot,
  model,
  firstPartyCli,
  nativeAuthentication,
}: {
  account: ExecutionAccountSnapshot | undefined;
  projectRoot: string;
  model: string | undefined;
  firstPartyCli: boolean;
  nativeAuthentication: boolean;
}): { env: Record<string, string>; token?: string; baseUrl?: string; nativeAccount: boolean } {
  const profile = account ? resolveByAccountRef(projectRoot, account.accountRef) : undefined;
  if (!account || (!profile && firstPartyCli && nativeAuthentication) || (profile?.syntheticNative && firstPartyCli)) {
    if (!firstPartyCli) throw new Error('Claude Code account is unavailable or changed');
    return { env: {}, nativeAccount: true };
  }
  if (!profile || profile.authType !== account.authType)
    throw new Error('Claude Code account is unavailable or changed');
  assertClaudeAdapterAccount(profile);
  if (
    validateRuntimeProviderBinding('anthropic', profile, model) ||
    claudeExecutionAccountSnapshot(profile).accountRevision !== account.accountRevision
  )
    throw new Error('Claude Code account is unavailable or changed');
  if (profile.authType === 'oauth') {
    const token = profile.envVars?.CLAUDE_CODE_OAUTH_TOKEN;
    if (!token) throw new Error('Claude Code subscription is unavailable');
    return { token, env: { CLAUDE_CODE_OAUTH_TOKEN: token }, nativeAccount: false };
  }
  if (!profile.baseUrl || !profile.apiKey) throw new Error('Claude Code gateway account is unavailable');
  const url = new URL(profile.baseUrl);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Claude Code gateway address is unavailable');
  return {
    baseUrl: profile.baseUrl,
    nativeAccount: false,
    env: {
      ANTHROPIC_API_KEY: profile.apiKey,
      ANTHROPIC_BASE_URL: profile.baseUrl,
      ...(loopback ? { NO_PROXY: '127.0.0.1,localhost,::1' } : {}),
    },
  };
}
export function buildClaudePrintAccountEnv(
  options: AgentServiceOptions,
  home: string,
  nativeAccount: boolean,
  accountAuthEnv: Record<string, string>,
  readOnly: boolean,
) {
  const envOverrides = buildClaudeEnvOverrides(options.callbackEnv, {
    contextNativeWindowTokens: options.contextNativeWindowTokens,
  });
  if (options.accountEnv) {
    for (const [k, v] of Object.entries(options.accountEnv)) envOverrides[k] = v;
  }
  if (options.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'subscription') {
    for (const denyKey of SUBSCRIPTION_MODE_DENY_KEYS) envOverrides[denyKey] = null;
  }
  const env = {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? null,
    ComSpec: process.env.ComSpec ?? null,
    PATHEXT: process.env.PATHEXT ?? null,
    ...(nativeAccount
      ? {
          HOME: home,
          USERPROFILE: home,
          APPDATA: process.env.APPDATA ?? null,
          LOCALAPPDATA: process.env.LOCALAPPDATA ?? null,
          TEMP: process.env.TEMP ?? null,
          TMP: process.env.TMP ?? null,
          ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
          ...(process.platform === 'darwin' ? { USER: process.env.USER || userInfo().username } : {}),
        }
      : {
          HOME: home,
          USERPROFILE: home,
          APPDATA: home,
          LOCALAPPDATA: home,
          TEMP: home,
          TMP: home,
          CLAUDE_CONFIG_DIR: home,
        }),
    ...envOverrides,
    ...accountAuthEnv,
    ...(readOnly ? { CAT_CAFE_READONLY: 'true' } : {}),
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  applyClaudeTokenAccountEnv(env, Boolean(accountAuthEnv.CLAUDE_CODE_OAUTH_TOKEN));
  if (readOnly) {
    return Object.fromEntries(
      Object.entries(env).filter(
        ([key]) => !INVOCATION_TRANSPORT_ENV_KEYS.some((transportKey) => transportKey === key.toUpperCase()),
      ),
    );
  }
  return env;
}

export function claudePrintSettingSourceArgs(readOnly: boolean, apiKeyMode: boolean) {
  return readOnly ? ['--setting-sources='] : ['--setting-sources', apiKeyMode ? 'project,local' : 'project,local,user'];
}

export async function appendClaudePrintSettings(
  args: string[],
  { dir, cwd, home }: { dir: string; cwd: string; home: string },
  managedToken: boolean,
  readOnly: boolean,
  compactionPlan: AgentServiceOptions['compactionLaunchPlan'],
) {
  const launchSettings = readOnly
    ? '{"disableAllHooks":true}'
    : compactionPlan?.ready
      ? compactionPlan.settingsDocument
      : undefined;
  const settings = managedToken
    ? await composeClaudeTokenSettingsDocument(
        launchSettings,
        cwd,
        claudeSettingSources(args),
        join(home, 'settings.json'),
      )
    : launchSettings;
  if (settings) {
    const path = join(
      dir,
      managedToken ? 'token-settings.json' : readOnly ? 'read-only-settings.json' : 'compaction-settings.json',
    );
    await writeFile(path, settings, { mode: 0o600 });
    args.push('--settings', path);
  }
}

export type ClaudePrintSession = {
  dir: string;
  file: string;
  home: string;
  cwd: string;
  projectRoot: string;
  fingerprint: string;
  fingerprintRoot: string;
  needsFingerprint: boolean;
  firstPartyCli: boolean;
  nativeAccount: boolean;
};

export function cleanupClaudePrintSession(session: ClaudePrintSession) {
  return rm(session.dir, { recursive: true, force: true, maxRetries: 2 });
}

export async function prepareClaudePrintSession({
  catId,
  projectRoot,
  workingDirectory,
  instructions,
  authType,
  accountRevision,
  baseUrl,
  nativeAccount,
  firstPartyCli,
  resumeNativeSessionId,
}: {
  catId: string;
  projectRoot: string;
  workingDirectory: string;
  instructions: string;
  authType?: ExecutionAccountSnapshot['authType'];
  accountRevision?: ExecutionAccountSnapshot['accountRevision'];
  baseUrl?: string;
  nativeAccount: boolean;
  firstPartyCli: boolean;
  resumeNativeSessionId?: string;
}): Promise<ClaudePrintSession | { staleFingerprint: string } | undefined> {
  const cwd = await realpath(workingDirectory);
  const home = nativeAccount
    ? homedir()
    : join(
        resolveCatCafeDataRoot(),
        authType === 'oauth' ? 'claude-oauth-execution' : 'claude-api-execution',
        createHash('sha256')
          .update(JSON.stringify([projectRoot, accountRevision ?? 'native', baseUrl ?? '', cwd]))
          .digest('hex'),
      );
  const identityRoot = nativeAccount
    ? join(
        resolveCatCafeDataRoot(),
        'claude-native-identities',
        createHash('sha256')
          .update(JSON.stringify([catId, projectRoot, cwd]))
          .digest('hex'),
      )
    : home;
  const fingerprint = createHash('sha256').update(instructions).digest('hex');
  const fingerprintRoot = join(identityRoot, 'identity-fingerprints');
  let needsFingerprint = true;
  if (resumeNativeSessionId) {
    const saved = await readFile(join(fingerprintRoot, resumeNativeSessionId), 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      },
    );
    // Legacy official sessions predate fingerprints. The caller still supplies the exact authorized resume ID.
    if (saved === undefined && !firstPartyCli) return;
    if (saved !== undefined && saved !== fingerprint) {
      return firstPartyCli && /^[a-f0-9]{64}$/u.test(saved) ? { staleFingerprint: saved } : undefined;
    }
    needsFingerprint = saved === undefined;
  }
  await mkdir(identityRoot, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(identityRoot, 'identity-'));
  const session: ClaudePrintSession = {
    dir,
    file: join(dir, 'system.txt'),
    home,
    cwd,
    projectRoot,
    fingerprint,
    fingerprintRoot,
    needsFingerprint,
    firstPartyCli,
    nativeAccount,
  };
  try {
    await writeFile(session.file, instructions, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await cleanupClaudePrintSession(session);
    throw error;
  }
  return session;
}

type ClaudePrintFrames = Awaited<ReturnType<NonNullable<AgentAdapterNativeRuntime['run']>>>;

export async function* rememberClaudePrintIdentity(
  frames: ClaudePrintFrames,
  session: ClaudePrintSession,
  nativeId: string,
  bornHere: boolean,
  signal: AbortSignal,
): ClaudePrintFrames {
  let initialized = false;
  let completed = false;
  for await (const frame of frames) {
    if (frame.kind === 'record' && frame.value && typeof frame.value === 'object') {
      const event = frame.value as Record<string, unknown>;
      if (event.type === 'system' && event.subtype === 'init') initialized = event.session_id === nativeId;
      if (event.type === 'result') {
        completed =
          event.subtype === 'success' &&
          event.is_error !== true &&
          (event.session_id === undefined || event.session_id === nativeId);
      }
    }
    if (
      session.needsFingerprint &&
      initialized &&
      !signal.aborted &&
      (bornHere || (frame.kind === 'exit' && frame.code === 0 && completed))
    ) {
      await mkdir(session.fingerprintRoot, { recursive: true, mode: 0o700 });
      const file = join(session.fingerprintRoot, nativeId);
      await writeFile(file, session.fingerprint, { mode: 0o600, flag: 'wx' }).catch(
        async (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST' || (await readFile(file, 'utf8')) !== session.fingerprint) throw error;
        },
      );
      session.needsFingerprint = false;
    }
    yield frame;
  }
}
