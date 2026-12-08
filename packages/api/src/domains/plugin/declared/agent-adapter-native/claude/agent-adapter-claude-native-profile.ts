import { createHash, randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentAdapterNativeRuntime, AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import {
  type WindowsProviderHostScope,
  type WindowsProviderLaunch,
  windowsWorkingDirectory,
} from '../../../../../utils/windows-provider-host.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { forkClaudeSdkHistory } from '../../../../cats/services/session/import/ClaudeSdkHistory.js';
import { claudeSessionTranscriptPath } from '../../../../cats/services/session/import/claude-transcript-path.js';
import {
  hasClaudeRegisteredSessionWriter,
  hasClaudeSessionWriter,
} from '../../../../cats/services/session/import/LocalSessionInspection.js';
import {
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
  launchPlatformAgentAdapterProcess,
} from '../../agent-adapter/agent-adapter-platform-process.js';
import { inspectAgentExistingProfile } from '../../agent-adapter/agent-existing-profile-acl.js';
import { resolveClaudeExecutable } from './agent-adapter-claude-executable.js';

type OpenProcess = NonNullable<AgentAdapterNativeRuntime['openProcess']>;
const nativeId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const samePath = (a: string, b: string) => pathsEqual(a, b);
export function claudeNativeWorkspaceSettings(profile: string, cwd: string, allowLocalReader: boolean, signal?: AbortSignal) {
  return inspectAgentExistingProfile({
    profile,
    profileFiles: [join(profile, 'settings.json'), join(profile, '.credentials.json'), join(profile, '.claude.json'), join(homedir(), '.claude.json')],
    cwd,
    workspaceConfigDirectory: '.claude',
    workspaceFiles: ['settings.json', 'settings.local.json'],
    allowLocalReader,
  }, signal);
}
const systemKeys = [
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'PATH',
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'ProgramData',
  'ProgramFiles',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'LANG',
  'LC_ALL',
] as const;

export interface ClaudeNativeProfileRequest {
  readonly invocationId: string;
  readonly durableSessionId: string;
  readonly owner: string;
  readonly projectRoot: string;
  readonly cwd: string;
  readonly model: string;
  readonly effort?: string;
  readonly command?: string;
  readonly configRoot?: string;
  readonly permissionMode: 'bypassPermissions' | 'plan';
  readonly mcpConfigPath?: string;
  readonly mcpServerNames: readonly string[];
  readonly settingsPath?: string;
  readonly resumeNativeSessionId?: string;
  readonly callbackEnv?: Record<string, string>;
  readonly assertCurrent: () => void | Promise<void>;
}

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected('Claude native profile: ' + reason);
}

export function claudeNativeLoginMethod(stdout: string, profile: string, code: number | null | undefined) {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return;
  }
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  if (
    row.apiProvider !== 'firstParty' ||
    typeof row.configDirectory !== 'string' ||
    !samePath(row.configDirectory, profile)
  )
    return;
  if (code === 1 && row.loggedIn === false && row.authMethod === 'none') return 'none';
  if (code === 0 && row.loggedIn === true && (row.authMethod === 'claude.ai' || row.authMethod === 'oauth_token'))
    return row.authMethod;
}

export function claudeNativeProfileArgs(input: ClaudeNativeProfileRequest) {
  const readOnly = input.permissionMode === 'plan';
  return [
    '--output-format',
    'stream-json',
    '--verbose',
    '--input-format',
    'stream-json',
    ...(input.effort ? ['--effort', input.effort] : []),
    '--model',
    input.model,
    ...(input.resumeNativeSessionId ? ['--resume=' + input.resumeNativeSessionId] : []),
    ...(readOnly ? ['--tools', ''] : []),
    '--setting-sources=' + (readOnly ? '' : 'user,project,local'),
    '--strict-mcp-config',
    '--permission-mode',
    input.permissionMode,
    ...(!readOnly ? ['--allow-dangerously-skip-permissions'] : []),
    '--include-partial-messages',
    ...(!readOnly ? ['--chrome'] : []),
    ...(input.mcpConfigPath ? ['--mcp-config', input.mcpConfigPath] : []),
    ...(input.settingsPath ? ['--settings', input.settingsPath] : []),
  ];
}

async function readNativeAuth(process: AgentAdapterProcess, signal: AbortSignal) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const collect = async (chunks: AsyncIterable<Uint8Array>) => {
    const bytes: Buffer[] = [];
    let size = 0;
    for await (const chunk of chunks) {
      size += chunk.byteLength;
      if (size > 8_192) rejected('native login status exceeds its size limit');
      bytes.push(Buffer.from(chunk));
    }
    return Buffer.concat(bytes).toString('utf8');
  };
  try {
    const exit = (async () => {
      for await (const result of process.exit) return result.code;
    })();
    const result = await new Promise<{ stdout: string; code: number | null | undefined }>((ok, fail) => {
      const abort = addAbortListener(limit, () => fail(limit.reason));
      void Promise.all([collect(process.stdout), collect(process.stderr), exit]).then(
        ([stdout, , code]) => {
          abort[Symbol.dispose]();
          ok({ stdout, code });
        },
        (error) => {
          abort[Symbol.dispose]();
          fail(error);
        },
      );
    });
    return result;
  } finally {
    await process.terminate();
  }
}

async function profileFileGeneration(file: string) {
  // The ownership receipt includes metadata only. The OAuth source proof never reads stored credentials.
  const info = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!info) return;
  if (!info.isFile() || !samePath(await realpath(file), file)) rejected('profile file redirects');
  return digest([info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].map(String));
}

async function lacksWorkspaceClaudeSettings(cwd: string) {
  const optionalStat = (path: string) =>
    lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  try {
    // Only use the shortcut when adding project/local cannot add any settings.
    const roots = new Set([cwd]);
    for (let dir = cwd; ; dir = dirname(dir)) {
      const git = await optionalStat(join(dir, '.git'));
      // Linked worktrees can load settings from the main checkout. Let Claude resolve those sources.
      if (git && !git.isDirectory()) return false;
      if (git) roots.add(dir);
      if (git || dirname(dir) === dir) break;
    }
    const files = [...roots].flatMap((root) =>
      ['settings.json', 'settings.local.json'].map((name) => optionalStat(join(root, '.claude', name))),
    );
    return !(await Promise.all(files)).some(Boolean);
  } catch {
    return false;
  }
}

async function ownerReceipt(stateRoot: string, proof: string, create: boolean) {
  const root = join(stateRoot, 'claude-native-profile-ownership');
  if (create && (await mkdir(root, { recursive: true }))) hardenPrivateDirectory(root);
  const rootInfo = await lstat(root).catch(() => undefined);
  if (!rootInfo?.isDirectory() || !samePath(await realpath(root), root) || !isPrivateDirectorySecure([root]))
    return false;
  const file = join(root, proof);
  if (create) {
    await writeFile(file, proof, { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const info = await lstat(file).catch(() => undefined);
  return Boolean(
    info?.isFile() &&
      info.size === proof.length &&
      samePath(await realpath(file), file) &&
      (await readFile(file, 'utf8')) === proof,
  );
}

/** The current role, executable, same-user profile, and turn coordinates remain Host-owned. */
export async function prepareClaudeNativeProfileLease(
  request: ClaudeNativeProfileRequest,
  job: WindowsProviderHostScope,
  signal: AbortSignal,
) {
  const { invocationId, durableSessionId, owner, projectRoot, cwd, model, effort, resumeNativeSessionId } = request;
  if (
    job.execution.invocationId !== invocationId ||
    job.execution.userId !== owner ||
    !job.execution.threadId ||
    !durableSessionId ||
    !isAbsolute(projectRoot) ||
    !isAbsolute(cwd) ||
    !model ||
    model.startsWith('-') ||
    (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) ||
    Boolean(request.mcpConfigPath) !== request.mcpServerNames.length > 0 ||
    (request.permissionMode === 'plan' && request.mcpConfigPath) ||
    (resumeNativeSessionId && !nativeId.test(resumeNativeSessionId))
  )
    rejected('native turn coordinates are unavailable');

  const configured = request.configRoot ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  if (!isAbsolute(configured) || !(await lstat(configured).catch(() => undefined))?.isDirectory())
    rejected('existing profile is unavailable');
  const profile = await realpath(configured);
  if (!samePath(profile, resolve(configured))) rejected('existing profile is not private');
  const project = await realpath(projectRoot),
    working = await realpath(cwd);
  if (!samePath(working, resolve(cwd)) || !samePath(project, resolve(projectRoot))) rejected('workspace redirects');
  await request.assertCurrent();
  const native = await resolveClaudeExecutable(
    signal,
    request.command === 'claude' ? undefined : request.command,
    'native-profile',
  );
  if (!native) rejected('native executable is unavailable');
  const executableGeneration = await profileFileGeneration(native.executable);
  if (!executableGeneration) rejected('native executable is unavailable');
  const directory = native.supportsWindowsLocalProfile ? windowsWorkingDirectory(working) : undefined;
  const currentSettingsSources = async (checkSignal: AbortSignal) => {
    // Keep workspace settings behind the existing profile protection checks.
    const pinnedLocalProfile = process.platform !== 'win32' || native.supportsWindowsLocalProfile;
    const policy = await claudeNativeWorkspaceSettings(profile, working, pinnedLocalProfile, checkSignal);
    if (policy === 'profile_acl_probe_timeout') rejected('profile ACL inspection timed out');
    if (policy === 'profile_acl_probe_failed') rejected('profile ACL inspection did not complete');
    if (policy === 'profile_not_private') rejected('existing profile is not private');
    if (policy === 'workspace_unsafe' || ((policy === 'user' || policy === 'user_locked') && !pinnedLocalProfile))
      rejected('workspace settings are not protected');
    return policy;
  };
  const sources = await currentSettingsSources(signal);
  if (sources === 'user_locked' && !directory) rejected('workspace identity is unavailable');
  const lockedDirectory = sources === 'user_locked' ? directory : undefined;
  // The account belongs to the Host's active configuration root. A thread
  // can work on a different volume without transferring that authority.
  const accountDirectory =
    lockedDirectory && !samePath(project, working) ? windowsWorkingDirectory(project) : undefined;
  const assertAccountDirectory = () => {
    if (!accountDirectory) return;
    const active = resolveActiveProjectRoot();
    if (!samePath(active, project) || !isDeepStrictEqual(windowsWorkingDirectory(active), accountDirectory))
      rejected('active account directory identity changed');
  };
  assertAccountDirectory();
  const userOnly = sources === 'user' || sources === 'user_locked';
  const settingSources = request.permissionMode === 'plan' ? '' : userOnly ? 'user' : sources;
  // Reserve the final SDK host during auth probes. Each probe also holds its
  // own cwd before it can read the profile, including if the final host exits.
  const sdkHost = lockedDirectory ? await job.take() : undefined;
  if (lockedDirectory && sdkHost) await sdkHost.holdWorkingDirectory(lockedDirectory, signal);
  const assertLeaseCoordinates = async () => {
    assertAccountDirectory();
    if (
      !samePath(await realpath(cwd), working) ||
      (lockedDirectory && !isDeepStrictEqual(windowsWorkingDirectory(working), lockedDirectory))
    )
      rejected('workspace identity changed');
    if (!samePath(await realpath(configured), profile)) rejected('native profile changed');
  };
  const assertSettingsSources = async (checkSignal: AbortSignal) => {
    if ((await currentSettingsSources(checkSignal)) !== sources) rejected('workspace settings changed');
    await assertLeaseCoordinates();
  };
  const baseEnv = Object.fromEntries(systemKeys.map((key) => [key, process.env[key]]));
  const env = {
    ...baseEnv,
    CLAUDE_CONFIG_DIR: profile,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  };
  const credentialFile = join(profile, '.credentials.json');
  const userSettings = join(profile, 'settings.json');
  const projectSettings = join(working, '.claude', 'settings.json');
  const localSettings = join(working, '.claude', 'settings.local.json');
  const probe = async (settings: string) => {
    signal.throwIfAborted();
    const host = await job.take();
    if (lockedDirectory) await host.holdWorkingDirectory(lockedDirectory, signal);
    await assertLeaseCoordinates();
    await request.assertCurrent();
    signal.throwIfAborted();
    const nativeAuth = launchPlatformAgentAdapterProcess(host, {
      command: native.executable,
      args: ['--setting-sources=' + settings, 'auth', 'status'],
      cwd: working,
      env,
    });
    const { stdout, code } = await readNativeAuth(nativeAuth, signal);
    return claudeNativeLoginMethod(stdout, profile, code);
  };
  const settingsGeneration = async () => {
    const [login, user, project, local] = await Promise.all(
      [credentialFile, userSettings, projectSettings, localSettings].map(profileFileGeneration),
    );
    return !login && user ? digest(['settings:user', user, project, local]) : undefined;
  };
  const method = await probe(settingSources);
  if (method !== 'claude.ai' && (method !== 'oauth_token' || request.permissionMode !== 'bypassPermissions'))
    rejected('native CLI did not confirm a first-party subscription login');
  const readProfileGeneration =
    method === 'claude.ai' ? () => profileFileGeneration(credentialFile) : settingsGeneration;
  const generation = await readProfileGeneration();
  if (!generation) rejected('native Claude login could not be confirmed');
  const hasUserOAuthToken = () =>
    readFile(userSettings, 'utf8')
      .then((content) => {
        const settings: { env?: { CLAUDE_CODE_OAUTH_TOKEN?: unknown } } | null = JSON.parse(content);
        const token = settings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
        return typeof token === 'string' && Boolean(token.trim());
      })
      .catch(() => false);
  const unambiguousSettings =
    method === 'oauth_token' &&
    !userOnly &&
    (await hasUserOAuthToken()) &&
    (await lacksWorkspaceClaudeSettings(working));
  const readGeneration = async () => {
    if (unambiguousSettings && !(await lacksWorkspaceClaudeSettings(working))) return;
    return readProfileGeneration();
  };
  // Managed or ambient credentials can still appear with user, project and local disabled.
  if (
    method === 'oauth_token' &&
    ((await probe('')) !== 'none' ||
      (!userOnly &&
        !unambiguousSettings &&
        ((await probe('user')) !== 'oauth_token' || (await probe('project,local')) !== 'none')) ||
      (await readGeneration()) !== generation)
  )
    rejected('native authentication does not belong to the original user settings');

  const receiptKey = (id: string, threadId = job.execution.threadId, durableId = durableSessionId) =>
    digest([
      'claude-native-profile-v1',
      owner,
      threadId,
      job.execution.catId,
      durableId,
      project.toLowerCase(),
      working.toLowerCase(),
      ...(lockedDirectory ? [lockedDirectory.volume, lockedDirectory.file] : []),
      ...(accountDirectory ? [accountDirectory.volume, accountDirectory.file] : []),
      profile.toLowerCase(),
      generation,
      id.toLowerCase(),
    ]);
  const stateRoot = await realpath(resolveCatCafeDataRoot());
  if (resumeNativeSessionId) {
    const transcript = claudeSessionTranscriptPath(profile, working, resumeNativeSessionId);
    if (
      !(await ownerReceipt(stateRoot, receiptKey(resumeNativeSessionId), false)) ||
      !(await lstat(transcript).catch(() => undefined))?.isFile() ||
      !samePath(await realpath(transcript), transcript)
    )
      return {
        ok: false as const,
        code: 'resume_unavailable' as const,
        reason:
          'Claude native history ownership is unavailable; seal the idle old session before continuing in this conversation',
      };
  }

  const profileProof = randomBytes(32).toString('hex');
  const frozenArgs = claudeNativeProfileArgs(request).map((arg) =>
    arg.startsWith('--setting-sources=') ? '--setting-sources=' + settingSources : arg,
  );
  let launched = false;
  let onFailure: ((detail: { code?: string; message: string }) => void) | undefined;
  const openProcess: OpenProcess = async (input, spawnSignal) => {
    const lifetime = AbortSignal.any([signal, spawnSignal]);
    lifetime.throwIfAborted();
    if (launched || input.hostSessionId !== invocationId) rejected('SDK native launch is outside this lease');
    launched = true;
    const host = sdkHost ?? (await job.take());
    await assertSettingsSources(lifetime);
    if ((await profileFileGeneration(native.executable)) !== executableGeneration)
      rejected('native executable changed');
    if ((await readGeneration()) !== generation) rejected('native profile or login changed');
    const callbackEnv = Object.fromEntries(
      Object.entries(request.callbackEnv ?? {}).filter(
        ([key]) =>
          key.startsWith('CAT_CAFE_') && !/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|OAUTH_TOKEN|PROFILE_MODE)/.test(key),
      ),
    );
    const launch: WindowsProviderLaunch = {
      command: native.executable,
      // Launch only Host-owned argv, applying the admitted settings sources.
      args: frozenArgs,
      cwd: working,
      env: { ...env, ...callbackEnv, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
    };
    await request.assertCurrent();
    lifetime.throwIfAborted();
    return launchPlatformAgentAdapterProcess(host, launch, { onFailure });
  };
  const assertIdle = async () => {
    if (!resumeNativeSessionId) rejected('native control has no verified source');
    const source = claudeSessionTranscriptPath(profile, working, resumeNativeSessionId);
    if (
      (await hasClaudeRegisteredSessionWriter(profile, resumeNativeSessionId)) ||
      (await hasClaudeSessionWriter(source))
    )
      rejected('native session already has an active host lease');
  };
  return {
    ok: true as const,
    setOnFailure(cb?: (detail: { code?: string; message: string }) => void) {
      onFailure = cb;
    },
    workerLaunch: {
      profileProof,
      permissionMode: request.permissionMode,
      mcpEnabled: Boolean(request.mcpConfigPath),
      mcpServerNames: request.mcpServerNames,
      ...(request.mcpConfigPath ? { mcpConfigPath: request.mcpConfigPath } : {}),
      ...(request.settingsPath ? { settingsPath: request.settingsPath } : {}),
    },
    openProcess,
    assertIdle,
    async forkNative(target: { threadId: string; durableSessionId: string }) {
      if (!resumeNativeSessionId) rejected('native fork has no verified source');
      await assertIdle();
      await assertSettingsSources(signal);
      await request.assertCurrent();
      if ((await readGeneration()) !== generation) rejected('native profile login changed');
      const id = await forkClaudeSdkHistory(profile, working, resumeNativeSessionId, signal);
      if (!id || id === resumeNativeSessionId || !nativeId.test(id)) rejected('native fork returned no new session');
      const transcript = claudeSessionTranscriptPath(profile, working, id);
      await assertLeaseCoordinates();
      await request.assertCurrent();
      if (
        (await readGeneration()) !== generation ||
        !(await lstat(transcript).catch(() => undefined))?.isFile() ||
        !samePath(await realpath(transcript), transcript) ||
        !(await ownerReceipt(stateRoot, receiptKey(id, target.threadId, target.durableSessionId), true))
      )
        rejected('native fork ownership could not be confirmed');
      return id;
    },
    async bindNative(id: string) {
      await assertLeaseCoordinates();
      await request.assertCurrent();
      if (
        !launched ||
        resumeNativeSessionId ||
        !nativeId.test(id) ||
        (await readGeneration()) !== generation ||
        !(await ownerReceipt(stateRoot, receiptKey(id), true))
      )
        rejected('native history ownership could not be confirmed');
    },
  };
}
