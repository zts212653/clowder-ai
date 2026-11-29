import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeKimiEvent } from '@clowder-ai/agent-access/runtime/kimi-event-parser';
import { buildKimiLaunchArguments } from '@clowder-ai/agent-access/runtime/kimi-launch-arguments';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import {
  acquireKimiOAuthRefreshLease,
  findKimiManagedOAuthHome,
  readKimiManagedOAuthLaunch,
} from '../../../../config/kimi-managed-oauth.js';
import { writeFileAtomic } from '../../../../config/write-file-atomic.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { providerProfileAccountSnapshot } from '../../../cats/services/agents/invocation/execution-account-binding.js';
import { buildApiKeyEnv } from '../../../cats/services/agents/providers/kimi-config.js';
import {
  computeKimiL0Fingerprint,
  lookupKimiL0Fingerprint,
  recordKimiL0Fingerprint,
} from '../../../cats/services/agents/providers/kimi-l0-session-fingerprint.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { createAgentAdapterNativeProcess } from './agent-adapter-native-process.js';

const nativeId = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const workspaceTools = JSON.stringify(['select_tools', 'mcp__clowder-workspace__read_workspace_file']);
const privateConfig = [
  'auto_session_title = false',
  'merge_all_available_skills = false',
  'builtin_product_skills = false',
  'telemetry = false',
  '[tools]',
  `enabled = ${workspaceTools}`,
  '[experimental]',
  'tool-select = true',
  '',
].join('\n');

/** Kimi 2.6.3 needs deferred discovery to deliver the read tool schema on a fresh session. */
export function kimiWorkspaceMcpConfig(
  workspace: string,
  serverPath = fileURLToPath(new URL('./codex-workspace-read-server.js', import.meta.url)),
): string {
  return JSON.stringify({
    mcpServers: {
      'clowder-workspace': {
        deferred: true,
        command: process.execPath,
        args: [serverPath, workspace],
      },
    },
  });
}

type Session = {
  home: string;
  cwd: string;
  accountRevision: string;
  projectRoot: string;
  fingerprint: string;
  oauthCredentialVersion?: string;
  agentFile?: string;
};
const activations = new WeakMap<AbortSignal, Map<string, Session>>();

function cleanup(session: Session) {
  if (!session.agentFile) return;
  const identityDir = dirname(session.agentFile);
  if (dirname(identityDir) === session.home)
    void rm(identityDir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
}

/** Private Kimi print with one Host-owned workspace reader and an explicitly selected account. */
export const grantAgentAdapterKimiPrint: AgentAdapterRuntimeGrant = (request) => {
  const scope = request.hostSession;
  const catId = request.catId;
  if (!scope || !catId || request.activationSignal.aborted) return;
  const key = JSON.stringify([catId, scope.sessionId]);
  let sessions = activations.get(request.activationSignal);
  if (request.action === 'release') {
    const prior = sessions?.get(key);
    sessions?.delete(key);
    if (prior) cleanup(prior);
    return;
  }
  if (request.action !== 'openSession' && request.action !== 'startTurn') return;

  const options = scope.hostOptions;
  const account = scope.executionAccount;
  const projectRoot = options?.executionAccountProjectRoot;
  const model = (options?.executionPreferences?.model ?? scope.model)?.trim();
  if (
    !options ||
    !projectRoot ||
    !isAbsolute(projectRoot) ||
    !isAbsolute(scope.cwd) ||
    !model ||
    !account ||
    options.pluginNativeLaunch ||
    options.toolExecutionPolicy ||
    options.boundedWatcher ||
    options.liveCompanion ||
    options.requiredTools?.some((tool) => tool !== 'read_workspace_file') ||
    options.cliConfigArgs?.length ||
    options.contentBlocks?.some((block) => block.type !== 'text')
  )
    return;

  const readAccount = async () => {
    const profile = resolveByAccountRef(projectRoot, account.accountRef);
    if (
      profile?.client !== 'kimi' ||
      profile.authType !== account.authType ||
      profile.syntheticNative ||
      validateRuntimeProviderBinding('kimi', profile, model) ||
      // Explicit adapter members commonly persist as ACP. Existing Kimi members can retain their native client ID.
      !(['acp', 'kimi'] as const).some(
        (provider) => providerProfileAccountSnapshot(provider, profile).accountRevision === account.accountRevision,
      )
    )
      throw new Error('Kimi account is unavailable or changed');
    if (profile.authType === 'oauth') {
      const oauthHome = findKimiManagedOAuthHome(projectRoot, profile);
      if (!oauthHome) throw new Error('kimi_managed_oauth_home_required');
      return { authType: 'oauth' as const, oauthHome, ...(await readKimiManagedOAuthLaunch(oauthHome, model)) };
    }
    if (!profile.apiKey || !profile.baseUrl) throw new Error('Kimi gateway account is unavailable or changed');
    const url = new URL(profile.baseUrl);
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('Kimi gateway address is unavailable');
    return { authType: 'api_key' as const, apiKey: profile.apiKey, baseUrl: profile.baseUrl, loopback };
  };
  const versionPath = (home: string, id: string) => join(home, 'oauth-session-versions', id);
  const matchesOAuthSession = async (home: string, id: string, version: string) =>
    (await readFile(versionPath(home, id), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    })) === version;

  if (request.action === 'openSession') {
    return {
      async prepare(input, signal) {
        signal.throwIfAborted();
        request.activationSignal.throwIfAborted();
        const resume = input.resumeNativeSessionId;
        if (
          input.hostSessionId !== scope.sessionId ||
          input.instructions !== scope.instructions ||
          resume !== scope.resumeNativeSessionId ||
          (resume !== undefined && !nativeId.test(resume))
        )
          throw new Error('Kimi session request is outside the Host grant');
        const current = await readAccount();
        const cwd = await realpath(scope.cwd);
        const home = join(
          resolveCatCafeDataRoot(),
          current.authType === 'oauth' ? 'kimi-oauth-execution' : 'kimi-api-execution',
          createHash('sha256')
            .update(JSON.stringify([projectRoot, account.accountRevision, cwd, catId]))
            .digest('hex'),
        );
        const fingerprint = computeKimiL0Fingerprint(scope.instructions);
        const saved = resume ? lookupKimiL0Fingerprint(home, catId, resume) : undefined;
        if (resume && saved !== fingerprint)
          return { nativeSessionId: resume, ...(saved === undefined ? {} : { sessionFingerprint: saved }) };
        if (
          resume &&
          current.authType === 'oauth' &&
          !(await matchesOAuthSession(home, resume, current.credentialVersion))
        )
          return {};
        const session: Session = {
          home,
          cwd,
          projectRoot,
          accountRevision: account.accountRevision,
          fingerprint,
          ...(current.authType === 'oauth' ? { oauthCredentialVersion: current.credentialVersion } : {}),
        };
        if (!resume) {
          await mkdir(join(home, 'skills'), { recursive: true, mode: 0o700 });
          session.agentFile = join(await mkdtemp(join(home, 'identity-')), 'agent.md');
        }
        try {
          if (current.authType === 'oauth') {
            const link = join(home, 'credentials');
            await symlink(current.credentialDir, link, 'junction').catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST') throw error;
            });
            if ((await realpath(link)) !== current.credentialDir) throw new Error('kimi_managed_oauth_home_required');
          }
          const config =
            current.authType === 'oauth'
              ? `default_model = ${JSON.stringify(model)}\n${privateConfig}${current.launchConfig}`
              : privateConfig;
          writeFileAtomic(join(home, 'config.toml'), config, { mode: 0o600 });
          writeFileAtomic(join(home, 'mcp.json'), kimiWorkspaceMcpConfig(cwd), { mode: 0o600 });
          if (session.agentFile) {
            const name = catId.toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'cat';
            const identity = [
              '---',
              'name: cat-cafe-l0-' + name,
              'description: Managed member identity',
              `tools: ${workspaceTools}`,
              'subagents: []',
              '---',
              '',
              scope.instructions,
              '',
            ].join('\n');
            await writeFile(session.agentFile, identity, { mode: 0o600, flag: 'wx' });
          }
          signal.throwIfAborted();
          request.activationSignal.throwIfAborted();
          sessions ??= activations.get(request.activationSignal);
          if (!sessions) {
            const owned = new Map<string, Session>();
            sessions = owned;
            activations.set(request.activationSignal, owned);
            request.activationSignal.addEventListener(
              'abort',
              () => {
                for (const prior of owned.values()) cleanup(prior);
                owned.clear();
              },
              { once: true },
            );
          }
          const prior = sessions.get(key);
          if (prior) cleanup(prior);
          sessions.set(key, session);
        } catch (error) {
          cleanup(session);
          throw error;
        }
        return resume ? { nativeSessionId: resume, sessionFingerprint: saved } : { agentFile: session.agentFile };
      },
    };
  }

  const session = sessions?.get(key);
  const prompt = scope.prompt;
  const resume = scope.nativeSessionId;
  if (
    !session ||
    session.projectRoot !== projectRoot ||
    session.accountRevision !== account.accountRevision ||
    prompt === undefined ||
    (resume ? !nativeId.test(resume) : !session.agentFile)
  )
    return;

  let launched = false;
  const run = createAgentAdapterNativeProcess(async ({ hostSessionId, args, stdin }) => {
    const launch = {
      prompt,
      model: scope.model,
      imageAccessDirs: [],
      resumeSessionId: resume,
      agentFile: resume ? undefined : session.agentFile,
    };
    const expected = buildKimiLaunchArguments(launch).args;
    if (
      launched ||
      hostSessionId !== scope.sessionId ||
      stdin !== undefined ||
      args.length !== expected.length ||
      args.some((value, index) => value !== expected[index])
    )
      throw new Error('Kimi process request is outside the Host grant');
    launched = true;
    const command = resolveCliCommand('kimi');
    if (!command) throw new Error('Kimi executable is unavailable');
    const current = await readAccount();
    if (current.authType === 'oauth' && current.credentialVersion !== session.oauthCredentialVersion)
      throw new Error('kimi_managed_oauth_credential_changed');
    await options.beforeProviderLaunch?.({
      v: 1,
      message: { body: prompt },
      nativeInstructions: resume ? [] : [{ body: scope.instructions, injectionDecision: 'native_agent_file_compiled' }],
      runtime: { provider: 'kimi', carrier: 'stream_json', protocol: 'stream-json', model },
      tools: { finalSurface: 'unknown' },
      providerNativeVisibility: 'unknown',
    });
    const home = session.home;
    return {
      command,
      cwd: session.cwd,
      // KIMI_MODEL_NAME selects the bound temporary model; --model resolves a config.toml alias instead.
      args: buildKimiLaunchArguments({
        ...launch,
        model: current.authType === 'oauth' ? model : undefined,
        skillsDirectory: join(home, 'skills'),
      }).args,
      env: {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? null,
        ComSpec: process.env.ComSpec ?? null,
        PATHEXT: process.env.PATHEXT ?? null,
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        TEMP: home,
        TMP: home,
        KIMI_CODE_HOME: home,
        KIMI_CODE_EXPERIMENTAL_FLAG: '1',
        KIMI_CODE_BUILTIN_PRODUCT_SKILLS: '0',
        KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: '0',
        KIMI_DISABLE_TELEMETRY: '1',
        ...(current.authType === 'api_key' && current.loopback ? { NO_PROXY: '127.0.0.1,localhost' } : {}),
        ...(current.authType === 'oauth'
          ? {}
          : buildApiKeyEnv(model, {
              CAT_CAFE_KIMI_API_KEY: current.apiKey,
              CAT_CAFE_KIMI_BASE_URL: current.baseUrl,
              KIMI_MODEL_CAPABILITIES: 'tool_use,dynamically_loaded_tools',
            })),
      },
      invocationId: options.invocationId,
      async assertLaunchCurrent() {
        request.activationSignal.throwIfAborted();
        const approved = await readAccount();
        if (
          approved.authType === 'oauth' &&
          (approved.credentialVersion !== session.oauthCredentialVersion ||
            (await realpath(join(home, 'credentials'))) !== approved.credentialDir)
        )
          throw new Error('kimi_managed_oauth_credential_changed');
        if ((await realpath(scope.cwd)) !== session.cwd) throw new Error('Kimi workspace changed');
      },
    };
  });

  return {
    async run(input, signal) {
      const lifetime = AbortSignal.any([signal, request.activationSignal]);
      return (async function* () {
        const current = await readAccount();
        const release =
          current.authType === 'oauth' ? await acquireKimiOAuthRefreshLease(current.oauthHome, lifetime) : undefined;
        let observed = resume;
        try {
          const stream = await run(input, lifetime);
          for await (const frame of stream) {
            if (!observed && frame.kind === 'record') {
              const event = normalizeKimiEvent(frame.value);
              if (event.kind !== 'ignored' && event.sessionId && nativeId.test(event.sessionId)) {
                observed = event.sessionId;
                recordKimiL0Fingerprint(session.home, catId, observed, session.fingerprint);
              }
            }
            if (
              observed &&
              current.authType === 'oauth' &&
              frame.kind === 'exit' &&
              frame.code === 0 &&
              !lifetime.aborted
            ) {
              const refreshed = await readAccount();
              if (refreshed.authType === 'oauth') {
                await mkdir(join(session.home, 'oauth-session-versions'), { recursive: true, mode: 0o700 });
                writeFileAtomic(versionPath(session.home, observed), refreshed.credentialVersion, { mode: 0o600 });
                session.oauthCredentialVersion = refreshed.credentialVersion;
              }
            }
            yield frame;
          }
        } finally {
          await release?.();
        }
      })();
    },
  };
};
