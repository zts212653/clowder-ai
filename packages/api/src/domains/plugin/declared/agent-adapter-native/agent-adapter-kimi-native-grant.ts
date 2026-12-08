import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredCredentialValues } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import type { CatId } from '@cat-cafe/shared';
import { acquireKimiOAuthRefreshLease } from '../../../../config/native-accounts/kimi-managed-oauth.js';
import { writeFileAtomic } from '../../../../config/write-file-atomic.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { resolveKimiRuntimePaths } from '../../../../utils/kimi-cli-runtime.js';
import { parseKimiModelMetadata, readKimiModelMetadata } from '../../../../utils/kimi-model-metadata.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { bindWindowsProviderHostScope, windowsProviderHostScopeFor } from '../../../../utils/windows-provider-host.js';
import { sanitizeRawEvent } from '../../../cats/services/agents/providers/codex-audit-hooks.js';
import {
  appendLocalImagePathHints,
  collectImageAccessDirectories,
} from '../../../cats/services/agents/providers/image-cli-bridge.js';
import { extractTrustedImagePaths } from '../../../cats/services/agents/providers/image-paths.js';
import {
  buildApiKeyEnv,
  readKimiConfiguredModel,
  resolveKimiModelAlias,
} from '../../../cats/services/agents/providers/kimi-config.js';
import {
  buildKimiL0AgentFileContent,
  buildKimiLaunchArguments,
  isKimiNativeL0ChannelAvailable,
} from '../../../cats/services/agents/providers/kimi-l0-agent-file.js';
import {
  computeKimiL0Fingerprint,
  lookupKimiL0Fingerprint,
  recordKimiL0Fingerprint,
} from '../../../cats/services/agents/providers/kimi-l0-session-fingerprint.js';
import {
  captureKimiMcpConfig,
  type KimiMcpLease,
  prepareKimiMcpConfig,
} from '../../../cats/services/agents/providers/kimi-mcp-config.js';
import { deferKimiMcpTools } from '../../../cats/services/agents/providers/kimi-mcp-surface.js';
import {
  assertKimiMemberAccount,
  captureKimiMemberOptions,
  prepareKimiMemberProfile,
} from '../../../cats/services/agents/providers/kimi-scoped-native.js';
import { ensureKimiSecretHooks } from '../../../cats/services/agents/providers/kimi-secret-hooks.js';
import { compileL0ViaSubprocess } from '../../../cats/services/agents/providers/l0-compiler.js';
import type { AgentService, AgentServiceOptions } from '../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { createAgentAdapterNativeProcess } from './agent-adapter-native-process.js';
import { resolveKimiEffortLevel } from './kimi/kimi-effort.js';
import { kimiAdapterPrivateConfig, resolveKimiAdapterAccount } from './kimi-adapter-account.js';

export { createKimiLocalSessionReader as grantKimiLocalSessions } from '../../../cats/services/session/import/KimiLocalSessionReader.js';

/** A verified catalog action can read only the native tool's model metadata, once. */
export function grantKimiCatalog(activation: AbortSignal) {
  let started = false;
  return {
    async readCatalog(requested: AbortSignal) {
      const signal = AbortSignal.any([activation, requested]);
      signal.throwIfAborted();
      if (started) throw new Error('catalog_request_not_approved');
      started = true;
      const home = await realpath(resolveKimiRuntimePaths({}).shareDir).catch(() => undefined);
      const path = home && join(home, 'config.toml');
      const physical = path && (await realpath(path).catch(() => undefined));
      signal.throwIfAborted();
      if (!path || !physical || !pathsEqual(path, physical)) return { models: [] };
      const file = await open(physical, 'r');
      try {
        const info = await file.stat();
        const maxCatalogBytes = 256 * 1024;
        if (!info.isFile() || info.size > maxCatalogBytes) return { models: [] };
        const buffer = Buffer.alloc(info.size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        signal.throwIfAborted();
        if (bytesRead !== info.size) return { models: [] };
        const metadata = parseKimiModelMetadata(buffer.toString('utf8', 0, bytesRead));
        return {
          defaultModel: metadata?.defaultModel,
          thinkingEnabled: metadata?.thinkingEnabled,
          models: (metadata?.models ?? []).map(({ alias, defaultEffort, efforts }) => ({
            alias,
            defaultEffort,
            efforts,
          })),
        };
      } finally {
        await file.close();
      }
    },
  };
}

export function kimiNativeMemberPreparation(catId: CatId) {
  const nativePreparation = {
    injectsL0Natively: isKimiNativeL0ChannelAvailable,
    supportsToolExecutionPolicy: (policy) =>
      policy.mode === 'plugin_native' && Boolean(policy.memberSession) && isKimiNativeL0ChannelAvailable(),
    assertScopedMemberAccount: assertKimiMemberAccount,
    async captureInvocationOptions(input) {
      return {
        frozenKimiMcpConfig: await captureKimiMcpConfig({
          callbackEnv: { CAT_CAFE_CAT_ID: catId, ...input.accountEnv },
          workingDirectory: input.workingDirectory,
          mcpServerPath: process.env.CAT_CAFE_MCP_SERVER_PATH,
          mcpSupport: input.mcpSupport,
        }),
      };
    },
    freshnessCarrierCapability: () => ({
      provider: 'kimi',
      carrier: 'kimi_stream_json',
      deliverySemantics: 'unsupported',
      activeInvocationGuidance: 'unsupported',
    }),
  } satisfies Pick<
    AgentService,
    | 'injectsL0Natively'
    | 'captureInvocationOptions'
    | 'freshnessCarrierCapability'
    | 'supportsToolExecutionPolicy'
    | 'assertScopedMemberAccount'
  >;
  return {
    nativePreparation,
    resolveInstructions: (options: AgentServiceOptions) =>
      compileL0ViaSubprocess({
        catId,
        frozenInput: options.frozenL0Input,
        requireFrozenInput: true,
        userId: options.callbackEnv?.CAT_CAFE_USER_ID,
        ...(options.pluginNativeLaunch
          ? { projection: 'scoped-member' as const, runtimeModel: options.accountEnv?.KIMI_MODEL_NAME }
          : {}),
      }),
  };
}

const nativeId = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const workspaceTools = JSON.stringify(['select_tools', 'mcp__clowder-workspace__read_workspace_file']);

/** Corroborate a Worker binding from the admitted child's output before updating Host-owned stores. */
function readPrintBindingEvidence(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record.line === 'string') {
    const id = /To resume this session:\s*kimi\s+-r\s+([a-z0-9-]+)/i.exec(record.line)?.[1];
    return id && nativeId.test(id) ? id : undefined;
  }
  if (record.role !== 'assistant' && !(record.role === 'meta' && record.type === 'session.resume_hint')) return;
  const id = [record.session_id, record.sessionId].find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0,
  );
  return id && nativeId.test(id) ? id : undefined;
}

/** Kimi 2.6.3 needs deferred discovery to deliver the read tool schema on a fresh session. */
export function kimiWorkspaceMcpConfig(
  workspace: string,
  serverPath = fileURLToPath(new URL('./codex/codex-workspace-read-server.js', import.meta.url)),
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
  scoped?: Awaited<ReturnType<typeof prepareKimiMemberProfile>>;
  agentFile?: string;
};
const activations = new WeakMap<AbortSignal, Map<string, Session>>();

function cleanup(session: Session) {
  if (session.scoped) {
    void session.scoped.dispose().catch(() => {});
    return;
  }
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
  const scoped = captureKimiMemberOptions(options);
  const scopedLaunch = scoped?.pluginNativeLaunch;
  const account = scope.executionAccount;
  const projectRoot = options?.executionAccountProjectRoot;
  const mcpPlan = options?.frozenKimiMcpConfig;
  const requestedModel =
    (
      options?.callbackEnv?.CAT_CAFE_KIMI_MODEL_OVERRIDE ??
      options?.executionPreferences?.model ??
      scope.model
    )?.trim() ?? '';
  const local =
    !account &&
    (Boolean(mcpPlan) ||
      (options?.executionPreferences?.nativeAuthentication === true &&
        options.executionPreferences.configurationSource === 'native_tool'));
  const paths = mcpPlan ? resolveKimiRuntimePaths({ KIMI_CODE_HOME: mcpPlan.nativeDirectory }) : undefined;
  const model =
    paths &&
    requestedModel &&
    account?.authType !== 'api_key' &&
    options?.executionPreferences?.configurationSource !== 'native_tool'
      ? resolveKimiModelAlias(requestedModel, undefined, paths)
      : requestedModel;
  if (
    !options ||
    !projectRoot ||
    !isAbsolute(projectRoot) ||
    !isAbsolute(scope.cwd) ||
    (!model && !(local && mcpPlan)) ||
    (!account && !local) ||
    (options.toolExecutionPolicy && !scopedLaunch) ||
    options.boundedWatcher ||
    options.liveCompanion ||
    (!mcpPlan &&
      (options.requiredTools?.some((tool) => local || tool !== 'read_workspace_file') ||
        options.cliConfigArgs?.length ||
        options.contentBlocks?.some((block) => block.type !== 'text')))
  )
    return;

  const readAccount = () => resolveKimiAdapterAccount(projectRoot, account, model, mcpPlan?.nativeDirectory);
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
          (scopedLaunch && resume !== undefined) ||
          (resume !== undefined && !nativeId.test(resume))
        )
          throw new Error('Kimi session request is outside the Host grant');
        const cwd = await realpath(scope.cwd);
        let current = await readAccount();
        if (current.authType === 'native_tool' && mcpPlan && !scoped) {
          await ensureKimiSecretHooks({ KIMI_CODE_HOME: current.cliHome });
          // Installing Host hooks may replace config.toml, so capture the resulting account revision.
          current = await readAccount();
        }
        const home = join(
          resolveCatCafeDataRoot(),
          current.authType === 'native_tool'
            ? 'kimi-native-execution'
            : current.authType === 'oauth'
              ? 'kimi-oauth-execution'
              : 'kimi-api-execution',
          createHash('sha256')
            .update(JSON.stringify([projectRoot, current.revision, cwd, catId]))
            .digest('hex'),
        );
        const fingerprint = computeKimiL0Fingerprint(scope.instructions);
        const saved = resume
          ? (lookupKimiL0Fingerprint(home, catId, resume) ??
            (mcpPlan && current.authType === 'native_tool'
              ? lookupKimiL0Fingerprint(current.cliHome, catId, resume)
              : undefined))
          : undefined;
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
          accountRevision: current.revision,
          fingerprint,
          ...(current.authType === 'oauth' ? { oauthCredentialVersion: current.credentialVersion } : {}),
        };
        if (!resume && !scopedLaunch) {
          await mkdir(join(home, 'skills'), { recursive: true, mode: 0o700 });
          session.agentFile = join(await mkdtemp(join(home, 'identity-')), 'agent.md');
        }
        try {
          if (scoped) {
            session.scoped = await prepareKimiMemberProfile({ options: scoped, catId, l0: scope.instructions });
            session.agentFile = session.scoped.agentFile;
          }
          if (current.authType === 'oauth') {
            const link = join(home, 'credentials');
            await symlink(current.credentialDir, link, 'junction').catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST') throw error;
            });
            if ((await realpath(link)) !== current.credentialDir) throw new Error('kimi_managed_oauth_home_required');
          }
          if (!scoped && current.authType !== 'native_tool') {
            const config = kimiAdapterPrivateConfig(
              mcpPlan ? undefined : workspaceTools,
              model,
              current.authType === 'oauth' ? current.launchConfig : undefined,
            );
            writeFileAtomic(join(home, 'config.toml'), config, { mode: 0o600 });
            if (!mcpPlan) writeFileAtomic(join(home, 'mcp.json'), kimiWorkspaceMcpConfig(cwd), { mode: 0o600 });
          }
          if (session.agentFile && !scopedLaunch) {
            const name = catId.toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'cat';
            const identity = mcpPlan
              ? buildKimiL0AgentFileContent({
                  catId,
                  l0: scope.instructions,
                  additionalSystemPrompt: options.systemPrompt,
                })
              : [
                  '---',
                  `name: cat-cafe-l0-${name}`,
                  'description: Managed member identity',
                  `tools: ${local ? '[]' : workspaceTools}`,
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
    (account && session.accountRevision !== account.accountRevision) ||
    Boolean(session.scoped) !== Boolean(scopedLaunch) ||
    prompt === undefined ||
    (resume ? !nativeId.test(resume) : !session.agentFile)
  )
    return;

  let launched = false;
  const accountUnavailableMessage = 'Kimi account is unavailable or changed';
  const readLaunchAccount = async () => {
    const current = await readAccount();
    if (current.revision !== session.accountRevision) throw new Error(accountUnavailableMessage);
    return current;
  };
  const rejectAccountLaunch = (recordRejection: boolean): never => {
    if (recordRejection) scope.recordNativeLaunchRejected?.(accountUnavailableMessage);
    throw new Error(accountUnavailableMessage);
  };
  let mcpLease: KimiMcpLease | undefined;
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
    const current = await readLaunchAccount().catch(() => rejectAccountLaunch(true));
    if (current.authType === 'oauth' && current.credentialVersion !== session.oauthCredentialVersion)
      throw new Error('kimi_managed_oauth_credential_changed');
    const images = mcpPlan
      ? await extractTrustedImagePaths(options.contentBlocks, options.uploadDir, options.resolveTrustedImagePath)
      : [];
    await scopedLaunch?.assertCurrent();
    const submittedPrompt = appendLocalImagePathHints(prompt, images);
    const observedModel =
      model || (paths && current.authType === 'native_tool' ? readKimiConfiguredModel(undefined, paths) : undefined);
    const nativeMetadata =
      paths && current.authType === 'native_tool' ? readKimiModelMetadata(paths.configPath) : undefined;
    const nativeModel = nativeMetadata?.models.find((candidate) => candidate.alias === observedModel);
    const effort = mcpPlan
      ? resolveKimiEffortLevel(
          catId,
          observedModel,
          options.reasoningEffortOverride,
          options.executionPreferences,
          nativeMetadata?.thinkingEnabled === false ? null : nativeModel ? (nativeModel.efforts ?? null) : undefined,
        )
      : undefined;
    const instructions = session.agentFile && !resume ? await readFile(session.agentFile, 'utf8') : undefined;
    await options.beforeProviderLaunch?.({
      v: 1,
      message: { body: submittedPrompt },
      nativeInstructions:
        instructions === undefined ? [] : [{ body: instructions, injectionDecision: 'native_agent_file_compiled' }],
      runtime: {
        provider: 'kimi',
        carrier: 'stream_json',
        protocol: 'stream-json',
        ...(observedModel ? { model: observedModel } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
      },
      tools: { finalSurface: 'unknown' },
      providerNativeVisibility: 'unknown',
    });
    const home = session.scoped?.env.KIMI_CODE_HOME ?? session.home;
    return {
      command,
      cwd: session.cwd,
      // KIMI_MODEL_NAME selects the bound temporary model; --model resolves a config.toml alias instead.
      args: buildKimiLaunchArguments({
        ...launch,
        prompt: submittedPrompt,
        imageAccessDirs: collectImageAccessDirectories(images),
        ...(mcpPlan && !scoped ? { cliConfigArgs: options.cliConfigArgs } : {}),
        model: current.authType === 'api_key' ? undefined : model || undefined,
        skillsDirectory: session.scoped?.skillsDirectory ?? join(home, 'skills'),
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
        ...(mcpPlan && !scoped ? { ...options.callbackEnv, ...mcpLease?.env } : {}),
        ...session.scoped?.env,
        KIMI_CODE_HOME: current.authType === 'native_tool' ? current.cliHome : home,
        KIMI_CODE_EXPERIMENTAL_FLAG: '1',
        KIMI_CODE_BUILTIN_PRODUCT_SKILLS: '0',
        KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: '0',
        KIMI_DISABLE_TELEMETRY: '1',
        ...(effort !== undefined ? { KIMI_MODEL_THINKING_EFFORT: effort } : {}),
        ...(current.authType === 'api_key' && current.loopback ? { NO_PROXY: '127.0.0.1,localhost' } : {}),
        ...(current.authType === 'api_key'
          ? buildApiKeyEnv(model, {
              CAT_CAFE_KIMI_API_KEY: current.apiKey,
              CAT_CAFE_KIMI_BASE_URL: current.baseUrl,
              ...(!scoped ? { KIMI_MODEL_CAPABILITIES: 'tool_use,dynamically_loaded_tools' } : {}),
            })
          : {}),
      },
      invocationId: options.invocationId,
      onFailure: scope.recordNativeExitDetail,
      redactText: (text: string) => {
        const cleaned = sanitizeRawEvent(
          text,
          configuredCredentialValues({
            ...options.callbackEnv,
            ...options.accountEnv,
            ...mcpLease?.env,
            ...(current.authType === 'api_key' ? { KIMI_MODEL_API_KEY: current.apiKey } : {}),
          }),
        );
        return typeof cleaned === 'string' ? cleaned : '[redacted]';
      },
      ...(resume && scope.recordNativeExitDiagnostic
        ? { kimiResumeDiagnostic: { nativeSessionId: resume, report: scope.recordNativeExitDiagnostic } }
        : {}),
      async assertLaunchCurrent() {
        request.activationSignal.throwIfAborted();
        await scopedLaunch?.assertCurrent();
        const approved = await readLaunchAccount().catch(() => rejectAccountLaunch(false));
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

  const job = windowsProviderHostScopeFor(options.invocationId);
  let observed = resume;
  let observedNativeHome: string | undefined;
  let recorded = false;
  let launchLifetime: AbortSignal | undefined;
  return {
    async recordSessionFingerprint(input, requested) {
      requested.throwIfAborted();
      request.activationSignal.throwIfAborted();
      launchLifetime?.throwIfAborted();
      if (
        !launched ||
        resume !== undefined ||
        !observed ||
        sessions?.get(key) !== session ||
        input.hostSessionId !== scope.sessionId ||
        input.nativeSessionId !== observed ||
        input.fingerprint !== session.fingerprint
      ) {
        throw new Error('Native session binding is outside the Host grant');
      }
      if (recorded || scoped) return;
      recorded = true;
      recordKimiL0Fingerprint(session.home, catId, input.nativeSessionId, session.fingerprint);
      if (observedNativeHome)
        recordKimiL0Fingerprint(observedNativeHome, catId, input.nativeSessionId, session.fingerprint);
    },
    async run(input, signal) {
      const lifetime = AbortSignal.any([signal, request.activationSignal]);
      launchLifetime ??= lifetime;
      const frames = (async function* () {
        const current = await readLaunchAccount().catch(() => {
          const beforeLaunch = !launched;
          // Deny the turn's remaining launch authority before reporting that no provider started.
          launched = true;
          return rejectAccountLaunch(beforeLaunch);
        });
        const release =
          current.authType === 'oauth' ? await acquireKimiOAuthRefreshLease(current.oauthHome, lifetime) : undefined;
        try {
          if (mcpPlan && !scoped) {
            const callbackEnv = { ...options.callbackEnv, ...options.accountEnv, CAT_CAFE_CAT_ID: catId };
            mcpLease = await prepareKimiMcpConfig({
              callbackEnv,
              workingDirectory: session.cwd,
              frozenKimiMcpConfig: deferKimiMcpTools(mcpPlan),
            });
          }
          const credentials = configuredCredentialValues({
            ...options.callbackEnv,
            ...options.accountEnv,
            ...mcpLease?.env,
            ...(current.authType === 'api_key' ? { KIMI_MODEL_API_KEY: current.apiKey } : {}),
          });
          const stream = await run(input, lifetime);
          for await (const frame of stream) {
            if (!observed && frame.kind === 'record') {
              observed = readPrintBindingEvidence(frame.value);
              if (observed && mcpPlan && current.authType === 'native_tool') observedNativeHome = current.cliHome;
            }
            if (
              observed &&
              !scoped &&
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
            yield frame.kind === 'record' ? { ...frame, value: sanitizeRawEvent(frame.value, credentials) } : frame;
          }
        } finally {
          try {
            await mcpLease?.dispose();
          } finally {
            await release?.();
          }
        }
      })();
      if (!job) return frames;
      // The Worker consumes the stream after the launch grant leaves the initiating turn.
      return { [Symbol.asyncIterator]: () => bindWindowsProviderHostScope(() => frames, job) };
    },
  };
};
