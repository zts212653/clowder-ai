import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { readAcpImageBlocks, withAcpImages } from '../../../cats/services/agents/providers/acp/acp-image-input.js';
import { AgentAdapterAcpClient as AcpClient } from '../../../cats/services/agents/providers/acp/lifecycle/AcpChildLauncher.js';
import { createWindowsResidentAcpClient } from '../../../cats/services/agents/providers/acp/lifecycle/windows-resident-acp-client.js';
import type { AuditContext } from '../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { createAgentAdapterAcpRuntime } from '../agent-adapter/agent-adapter-acp-runtime.js';
import { hardenPrivateDirectory } from '../agent-adapter/agent-adapter-platform-process.js';
import { resolveKimiAdapterAccount } from './kimi-adapter-account.js';
import { kimiWorkspaceWriter, kimiWorkspaceWriterId, openKimiWorkspaceMcp } from './kimi-workspace-mcp.js';
import { writeKimiWorkspaceFile } from './kimi-workspace-write.js';

type Request = Parameters<AgentAdapterRuntimeGrant>[0];
type Scope = NonNullable<Request['hostSession']>;
type Options = NonNullable<Scope['hostOptions']>;
const exec = promisify(execFile);
const nativeIdPattern = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const rootPattern = /^carrier-[a-zA-Z0-9]+$/;
const permission = z.object({
  sessionId: z.string(),
  toolCall: z.object({ title: z.literal(kimiWorkspaceWriterId) }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string() })),
});

interface Launch {
  root: string;
  projectRoot: string;
  workspace: string;
  role: string;
  accountRevision: string;
  model: string;
  owner: string;
  thread: string;
  id?: string;
  mcp: Awaited<ReturnType<typeof openKimiWorkspaceMcp>>;
  openingAudit: AuditContext;
  resident?: ReturnType<typeof createWindowsResidentAcpClient>;
  turn?: { options: Options; signal: AbortSignal; cancelTurn(): void };
}
const activations = new WeakMap<
  AbortSignal,
  { launches: Map<string, Launch>; runtime: ReturnType<typeof createAgentAdapterAcpRuntime> }
>();

function workspaceClientState(activation: AbortSignal) {
  const existing = activations.get(activation);
  if (existing) return existing;
  const launches = new Map<string, Launch>();
  const runtime = createAgentAdapterAcpRuntime(async ({ hostSessionId, resumeNativeSessionId }, signal) => {
    const launch = launches.get(hostSessionId);
    if (!launch) throw new Error('Kimi workspace session is unavailable');
    await launch.resident?.client.close();
    signal.throwIfAborted();
    const current = await resolveKimiAdapterAccount(launch.projectRoot, undefined, launch.model);
    if (current.authType !== 'native_tool' || current.revision !== launch.accountRevision)
      throw new Error('Kimi account has changed');
    const command = resolveCliCommand('kimi');
    if (!command) throw new Error('Kimi executable is unavailable');
    const env = Object.fromEntries(
      ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'SystemDrive']
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    );
    const config: ConstructorParameters<typeof AcpClient>[0] = {
      command,
      args: ['acp'],
      waitForFinalUsage: true,
      cwd: launch.root,
      preparedEnv: {
        ...env,
        HOME: launch.root,
        USERPROFILE: launch.root,
        APPDATA: launch.root,
        LOCALAPPDATA: launch.root,
        TEMP: launch.root,
        TMP: launch.root,
        KIMI_CODE_HOME: current.cliHome,
        KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: '0',
        KIMI_DISABLE_TELEMETRY: '1',
        NO_PROXY: '127.0.0.1,localhost',
      },
      permissionHandler(request, respond) {
        // Kimi 2.8.1 omits arguments here. Allow only entrance to the Host's
        // one file tool. The MCP handler owns actual path and content consent.
        const parsed = permission.safeParse(request.params);
        const choice =
          launch.turn && !launch.turn.signal.aborted && parsed.success && parsed.data.sessionId === launch.id
            ? parsed.data.options.find(({ kind }) => kind === 'allow_once')
            : undefined;
        respond(choice ? { optionId: choice.optionId } : { cancelled: true });
      },
    };
    const audit = launch.turn?.options.auditContext ?? launch.openingAudit;
    const resident =
      process.platform === 'win32'
        ? createWindowsResidentAcpClient(
            config,
            { ...audit, executionId: audit.executionId ?? audit.invocationId },
            signal,
          )
        : undefined;
    launch.resident = resident;
    const client = resident?.client ?? new AcpClient(config);
    return {
      client,
      cwd: launch.root,
      async openSession() {
        await client.initialize();
        signal.throwIfAborted();
        if (client.agentCapabilities?.mcpCapabilities?.http !== true)
          throw new Error('Kimi workspace tool transport is unavailable');
        const result = resumeNativeSessionId
          ? await client.loadSession(resumeNativeSessionId, launch.root, [launch.mcp.server])
          : await client.newSession(launch.root, [launch.mcp.server]);
        const id = result.sessionId || resumeNativeSessionId;
        if (
          !id ||
          !nativeIdPattern.test(id) ||
          (resumeNativeSessionId && resumeNativeSessionId !== id) ||
          result.configOptions?.find((option) => option.id === 'model')?.currentValue !== launch.model
        )
          throw new Error('Kimi workspace session or model does not match');
        launch.id = id;
        if (!launch.turn) resident?.finishExecution(audit.invocationId);
        return { sessionId: id };
      },
    };
  }, activation);
  activation.addEventListener(
    'abort',
    () => {
      for (const launch of launches.values()) launch.mcp.close();
      launches.clear();
    },
    { once: true },
  );
  const state = { launches, runtime };
  activations.set(activation, state);
  return state;
}

export function usesKimiWorkspaceAcp(
  preferences: Options['executionPreferences'],
  account: Scope['executionAccount'],
): boolean {
  return (
    preferences?.workspaceWriteApproval === 'ask_user' &&
    preferences.nativeAuthentication &&
    preferences.configurationSource === 'native_tool' &&
    !account
  );
}

/** Undefined means ordinary print mode. A switched or old workspace session fails closed. */
export const grantKimiWorkspaceAcp: AgentAdapterRuntimeGrant = (request) => {
  const { activationSignal: activation, action, catId, hostSession: scope } = request;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  const previous = activations.get(activation)?.launches.get(key);
  const options = scope.hostOptions;
  const audit = options?.auditContext;
  const interaction = options?.runtimeInteractionPort;
  const projectRoot = options?.executionAccountProjectRoot;
  const prefs = options?.executionPreferences;
  const model = (prefs?.model ?? scope.model)?.trim();
  const enabled = usesKimiWorkspaceAcp(prefs, scope.executionAccount);
  if (action === 'openSession' ? !enabled : !previous) return;
  if (
    action !== 'release' &&
    action !== 'cancel' &&
    (!enabled ||
      !audit ||
      !interaction ||
      !projectRoot ||
      !isAbsolute(projectRoot) ||
      !isAbsolute(scope.cwd) ||
      !model ||
      audit.catId !== catId ||
      options?.toolExecutionPolicy ||
      options?.cliConfigArgs?.length ||
      options?.boundedWatcher ||
      options?.liveCompanion ||
      options?.pluginNativeLaunch ||
      options?.requiredTools?.some((name) => name !== kimiWorkspaceWriter) ||
      options?.contentBlocks?.some((block) => block.type !== 'text' && block.type !== 'image'))
  )
    return {};

  const { launches, runtime } = workspaceClientState(activation);
  return {
    acp: {
      async open(input, signal) {
        if (
          action !== 'openSession' ||
          !audit ||
          !projectRoot ||
          !model ||
          input.startup ||
          input.hostSessionId !== scope.sessionId ||
          input.resumeNativeSessionId !== scope.resumeNativeSessionId ||
          launches.has(key)
        )
          return { ok: false as const, code: 'failed' as const };
        const resume = input.resumeNativeSessionId;
        if (resume && !nativeIdPattern.test(resume)) return { ok: false as const, code: 'failed' as const };
        const active = AbortSignal.any([signal, activation]);
        active.throwIfAborted();
        const current = await resolveKimiAdapterAccount(projectRoot, undefined, model);
        const workspace = await realpath(scope.cwd);
        const hash = createHash('sha256')
          .update(
            JSON.stringify([
              audit.userId,
              audit.threadId,
              request.pluginId,
              catId,
              projectRoot,
              workspace,
              current.revision,
              model,
              scope.instructions,
            ]),
          )
          .digest('hex');
        const home = join(resolveCatCafeDataRoot(), 'kimi-workspace-sessions', hash);
        await mkdir(home, { recursive: true, mode: 0o700 });
        if (!pathsEqual(home, await realpath(home))) throw new Error('Kimi session storage changed');
        const rootName = resume
          ? await readFile(join(home, resume + '.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return '';
              throw error;
            })
          : '';
        // A print session has no workspace carrier manifest. Preserve its ID
        // and require a fresh conversation to opt into the new writer.
        if (resume && !rootPattern.test(rootName)) return { ok: false, code: 'resume_unavailable' };
        const root = resume ? join(home, rootName) : await mkdtemp(join(home, 'carrier-'));
        if (!pathsEqual(root, await realpath(root))) throw new Error('Kimi launch directory changed');
        const agents = join(root, '.kimi-code', 'agents');
        const agentFile = join(agents, 'agent.md');
        const role = `---\nname: agent\noverride: true\ndescription: Clowder managed workspace session\ntools: ["${kimiWorkspaceWriterId}"]\nsubagents: []\n---\n${scope.instructions}\n`;
        if (!resume) {
          hardenPrivateDirectory(root);
          const env = Object.fromEntries(
            ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT']
              .filter((key) => process.env[key])
              .map((key) => [key, process.env[key]]),
          );
          await exec('git', ['init', '--quiet', root], { env, signal: active, windowsHide: true });
          await mkdir(agents, { recursive: true, mode: 0o700 });
          await writeFile(agentFile, role, { flag: 'wx', mode: 0o600 });
        } else if ((await readFile(agentFile, 'utf8')) !== role) {
          throw new Error('Kimi workspace session role has changed');
        }
        const mcp = await openKimiWorkspaceMcp(async (file) => {
          const launch = launches.get(key);
          const turn = launch?.turn;
          const owner = turn?.options.auditContext;
          const port = turn?.options.runtimeInteractionPort;
          if (!launch?.id || !turn || !owner || !port) throw new Error('Kimi workspace turn is inactive');
          return writeKimiWorkspaceFile(file, {
            workspace: launch.workspace,
            signal: turn.signal,
            approve: async ({ target, content }) => {
              const id = randomUUID();
              const decision = await port.request(
                {
                  version: 1,
                  interactionId: id,
                  kind: 'approval',
                  owner,
                  provider: { providerId: 'kimi', method: kimiWorkspaceWriter, requestId: id, threadId: launch.id },
                  createdAt: Date.now(),
                  title: 'Kimi 请求创建工作区文件',
                  description: JSON.stringify({ target, content }, null, 2),
                  decisions: [
                    { id: 'allow', label: '批准本次写入', outcome: 'accept' },
                    { id: 'deny', label: '拒绝', outcome: 'decline' },
                  ],
                },
                { signal: turn.signal },
              );
              return decision.kind === 'decision' && decision.decisionId === 'allow';
            },
          });
        });
        const launch: Launch = {
          root,
          projectRoot,
          workspace,
          role: scope.instructions,
          accountRevision: current.revision,
          model,
          owner: audit.userId,
          thread: audit.threadId,
          openingAudit: audit,
          mcp,
        };
        launches.set(key, launch);
        let opened = false;
        try {
          const result = await runtime.open({ ...input, hostSessionId: key }, active);
          if (!result.ok) return result;
          if (!resume)
            await writeFile(join(home, result.nativeSessionId + '.json'), basename(root), { flag: 'wx', mode: 0o600 });
          opened = true;
          return result;
        } finally {
          if (!opened) {
            launches.delete(key);
            mcp.close();
            await runtime.release(key);
          }
        }
      },
      async prompt(input, signal) {
        const launch = launches.get(key);
        if (
          action !== 'startTurn' ||
          !launch ||
          !options ||
          !audit ||
          !projectRoot ||
          !launch.id ||
          launch.id !== scope.nativeSessionId ||
          input.hostSessionId !== scope.sessionId ||
          input.prompt !== scope.prompt ||
          launch.owner !== audit.userId ||
          launch.thread !== audit.threadId ||
          launch.projectRoot !== projectRoot ||
          launch.model !== model ||
          launch.role !== scope.instructions ||
          !pathsEqual(await realpath(scope.cwd), launch.workspace) ||
          (await resolveKimiAdapterAccount(projectRoot, undefined, launch.model)).revision !== launch.accountRevision
        )
          throw new Error('Kimi workspace turn no longer matches the approved session');
        const turnAbort = new AbortController();
        const active = AbortSignal.any([activation, signal, turnAbort.signal]);
        const images = await readAcpImageBlocks(
          options.contentBlocks,
          { image: true },
          active,
          options.uploadDir,
          options.resolveTrustedImagePath,
        );
        await options.beforeProviderLaunch?.({
          v: 1,
          message: { body: input.prompt },
          nativeInstructions: [{ body: scope.instructions, injectionDecision: 'native_agent_file_compiled' }],
          runtime: { provider: 'kimi', carrier: 'acp', protocol: 'acp', model: launch.model },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        return (async function* () {
          launch.turn = { options, signal: active, cancelTurn: () => turnAbort.abort('provider_cancelled') };
          try {
            launch.resident?.linkExecution({ ...audit, executionId: audit.executionId ?? audit.invocationId });
            yield* await runtime.prompt(
              { hostSessionId: key, prompt: input.prompt },
              active,
              undefined,
              withAcpImages(input.prompt, images),
            );
          } finally {
            const cancelled = active.aborted;
            turnAbort.abort('turn_ended');
            launch.turn = undefined;
            const resident = launch.resident;
            if (resident && (cancelled || !resident.client.isSafeForSingleFlightReuse)) await resident.client.close();
            else resident?.finishExecution(audit.invocationId);
          }
        })();
      },
      async cancel(id) {
        if (action !== 'cancel' || id !== scope.sessionId) return false;
        launches.get(key)?.turn?.cancelTurn();
        return runtime.cancel(key);
      },
      async release(id) {
        if (action !== 'release' || id !== scope.sessionId) return;
        const launch = launches.get(key);
        launches.delete(key);
        launch?.turn?.cancelTurn();
        launch?.mcp.close();
        await runtime.release(key);
      },
    },
  };
};
