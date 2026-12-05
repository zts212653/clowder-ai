import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { catRegistry, createCatId, type NativeSessionBinding } from '@cat-cafe/shared';
import { encodeAgyStreamJsonUserMessage } from '@clowder-ai/agent-access/runtime/agy/agy-stream-json-parser';
import { resolveByAccountRef } from '../../../../config/account-resolver.js';
import { resolveAgyFileAccountOwner } from '../../../../config/agy-quota-identity.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { hostAgyNativeAgentName } from '../../../cats/services/agents/providers/agy-native/launch/agy-session-compatibility.js';
import { agyAdapter, agyMcpAdapterDigest, matchesOfficialAgyNativeSource } from '../agent-adapter-official-clients.js';
import type { AgentAdapterV1Grant, ResolveAgentAdapterV1Grant } from '../agent-adapter-v1-access.js';
import { toPairedNativeRequest } from '../agent-adapter-v1-paired-types.js';
import { resolveSavedAgyAcpV1Grant } from './agent-adapter-agy-acp-grant.js';
import { grantSavedAgyAcp } from './agent-adapter-agy-mcp-grant.js';
import { createAgentAdapterNativeProcess } from './agent-adapter-native-process.js';

export const resolveAgyNativeV1Grant: ResolveAgentAdapterV1Grant = (admission, declaration) => {
  const { instance, packageRecord } = admission;
  const pairedMcp = instance.packageDigest === agyMcpAdapterDigest;
  if (
    pairedMcp &&
    instance.pluginId === agyAdapter.pluginId &&
    packageRecord.pluginId === agyAdapter.pluginId &&
    packageRecord.packageDigest === instance.packageDigest &&
    declaration.id === agyAdapter.contributionId &&
    matchesOfficialAgyNativeSource(packageRecord.provenance, instance.packageDigest)
  ) {
    return {
      sessionLifetime: 'turn',
      requireExactSavedResume: true,
      nativeRuntime(request) {
        const saved = grantSavedAgyAcp(toPairedNativeRequest(request, instance));
        if (saved || request.hostSession?.hostOptions?.registeredAcpLaunch?.agyProfile) return saved;
        return grantAgentAdapterAgy(request, instance.pluginInstanceId);
      },
    };
  }
  const savedAcp = resolveSavedAgyAcpV1Grant(admission, declaration);
  if (savedAcp) {
    return {
      requireExactSavedResume: true,
      nativeRuntime(request) {
        if (request.hostSession?.hostOptions?.registeredAcpLaunch) return savedAcp.nativeRuntime(request);
        // The release scope does not carry launch options. Clear whichever session exists.
        if (request.action === 'release') savedAcp.nativeRuntime(request);
        return grantAgentAdapterAgy(request, instance.pluginInstanceId);
      },
    };
  }
  if (
    instance.pluginId !== agyAdapter.pluginId ||
    packageRecord.pluginId !== agyAdapter.pluginId ||
    packageRecord.packageDigest !== instance.packageDigest ||
    declaration.id !== agyAdapter.contributionId ||
    !matchesOfficialAgyNativeSource(packageRecord.provenance, instance.packageDigest)
  )
    return;
  return {
    requireExactSavedResume: true,
    nativeRuntime: (request) => grantAgentAdapterAgy(request, instance.pluginInstanceId),
  };
};

const nativeId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
type Session = {
  root: string;
  cwd: string;
  lifetime: AbortController;
  native?: NativeSessionBinding;
  firstPartyCli: boolean;
  readOnly: boolean;
  managedAccount: boolean;
};
const activations = new WeakMap<AbortSignal, Map<string, Session>>();

/** The independent adapter translates stream-json. The Host owns the selected login, cwd, argv and read-only policy. */
function grantAgentAdapterAgy(
  request: Parameters<AgentAdapterV1Grant>[0],
  pluginInstanceId: string,
): ReturnType<AgentAdapterV1Grant> {
  const scope = request.hostSession;
  const activation = request.lifetime;
  if (!scope || !request.catId || activation.aborted || scope.hostOptions?.registeredAcpLaunch) return;
  const catId = createCatId(request.catId);
  const key = JSON.stringify([pluginInstanceId, catId, scope.sessionId]);
  let sessions = activations.get(activation);
  if (request.action === 'release') {
    sessions?.get(key)?.lifetime.abort();
    sessions?.delete(key);
    return;
  }
  const account = scope.executionAccount;
  const opts = scope.hostOptions;
  const project = opts?.executionAccountProjectRoot;
  const selected = opts?.agyAccount;
  const model = opts?.executionPreferences?.model ?? scope.model;
  const isFirstPartyCli =
    opts?.executionPreferences?.clientId === 'google' &&
    (!opts.executionPreferences.carrier || opts.executionPreferences.carrier === 'cli');
  if (
    !model ||
    !project ||
    !isAbsolute(project) ||
    !isAbsolute(scope.cwd) ||
    !opts ||
    opts.pluginNativeLaunch ||
    opts.boundedWatcher ||
    opts.liveCompanion ||
    opts.contentBlocks?.some((block) => block.type !== 'text') ||
    (!isFirstPartyCli &&
      (!account ||
        account.authType !== 'oauth' ||
        !selected ||
        opts.requiredTools?.length ||
        opts.cliConfigArgs?.length ||
        opts.toolExecutionPolicy))
  )
    return;
  const readOnly = isFirstPartyCli ? opts.toolExecutionPolicy?.mode === 'read_only' : true;
  const saved = isFirstPartyCli ? catRegistry.tryGet(catId)?.config.agyProfile : undefined;
  const profile = saved?.enabled && saved.carrier === 'native' ? saved : undefined;
  const autoApprove =
    !readOnly && profile?.autoApprove === true && opts.executionPreferences?.workspaceWriteApproval !== 'ask_user';
  const hasManagedAccount = Boolean(account && selected && account.authType === 'oauth');
  if (!hasManagedAccount && (!isFirstPartyCli || !opts.executionPreferences?.nativeAuthentication)) return;
  const agentName = hostAgyNativeAgentName(catId, readOnly ? 'readonly' : 'normal');
  const readAccount = () => {
    if (!hasManagedAccount || !account || !selected) return;
    const profile = resolveByAccountRef(project, account.accountRef);
    if (
      profile?.client !== 'google' ||
      profile.authType !== 'oauth' ||
      profile.syntheticNative ||
      profile.agy?.credentialHome !== selected.credentialHome
    )
      throw new Error('AGY execution account changed');
    const owner = resolveAgyFileAccountOwner(profile, selected.credentialHome);
    if (
      !owner?.snapshot.credentialVersion ||
      owner.snapshot.credentialVersion !== account.credentialVersion ||
      owner.snapshot.accountRevision !== account.accountRevision
    )
      throw new Error('AGY OAuth identity changed');
  };
  const makeRoot = (cwd: string) =>
    join(
      resolveCatCafeDataRoot(),
      'agy-adapter',
      createHash('sha256')
        .update(
          JSON.stringify([
            pluginInstanceId,
            catId,
            project,
            cwd,
            opts.auditContext?.userId,
            opts.auditContext?.threadId ?? scope.sessionId,
            account?.accountRevision ?? 'native',
            account?.credentialVersion ?? 'native',
          ]),
        )
        .digest('hex'),
    );
  if (request.action === 'openSession')
    return {
      async prepare(input, signal) {
        signal.throwIfAborted();
        activation.throwIfAborted();
        const resume = input.resumeNativeSessionId;
        if (
          input.hostSessionId !== scope.sessionId ||
          input.instructions !== scope.instructions ||
          resume !== scope.resumeNativeSessionId ||
          (resume && !nativeId.test(resume))
        )
          throw new Error('AGY session request is outside the Host grant');
        readAccount();
        const cwd = await realpath(scope.cwd);
        const root = makeRoot(cwd);
        const state: Session = {
          root,
          cwd,
          lifetime: new AbortController(),
          firstPartyCli: isFirstPartyCli,
          readOnly,
          managedAccount: hasManagedAccount,
        };
        if (resume) {
          const hash = await readFile(
            join(root, 'bindings', createHash('sha256').update(resume).digest('hex')),
            'utf8',
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          });
          if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return {};
          state.native = {
            v: 1,
            carrier: 'agy_stream_json',
            cliSessionId: resume,
            agentName,
            profileHome: await realpath(join(root, 'profiles', catId)),
            workspaceRoot: cwd,
            model,
            l0Hash: hash,
            permissionMode: autoApprove ? 'always-proceed' : 'request-review',
          };
        }
        signal.throwIfAborted();
        activation.throwIfAborted();
        if (!sessions) {
          sessions = new Map();
          activations.set(activation, sessions);
        }
        sessions.get(key)?.lifetime.abort();
        sessions.set(key, state);
        // The plugin reads only the agent name from this handle; the per-turn file stays in the Host launch plan.
        return { agentFile: join(agentName, 'agent.md'), ...(resume ? { nativeSessionId: resume } : {}) };
      },
    };
  const state = sessions?.get(key);
  const prompt = scope.prompt;
  if (
    request.action !== 'startTurn' ||
    !state ||
    prompt === undefined ||
    (state.native
      ? state.native.cliSessionId !== scope.nativeSessionId
      : !state.firstPartyCli && scope.nativeSessionId !== undefined)
  )
    return;
  let consumed = false;
  return {
    async run(input, signal) {
      const active = AbortSignal.any([signal, activation, state.lifetime.signal]);
      active.throwIfAborted();
      const expected = [
        '--agent',
        agentName,
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--print=',
        ...(scope.model ? ['--model', scope.model] : []),
        ...(scope.nativeSessionId ? ['--conversation', scope.nativeSessionId] : []),
      ];
      if (
        consumed ||
        input.hostSessionId !== scope.sessionId ||
        input.stdin !== `${encodeAgyStreamJsonUserMessage(prompt)}\n` ||
        input.args.length !== expected.length ||
        input.args.some((value, index) => value !== expected[index])
      )
        throw new Error('AGY process request is outside the Host grant');
      consumed = true;
      const cwd = await realpath(scope.cwd);
      if (cwd !== state.cwd || makeRoot(cwd) !== state.root) throw new Error('AGY session workspace or owner changed');
      readAccount();
      return (async function* () {
        const { prepareAgyNativeLaunch } = await import(
          '../../../cats/services/agents/providers/agy-native/agy-native-launch.js'
        );
        const { readAgyNativeEnvelope, verifiedInitSessionId, verifyAgyNativeResult } = await import(
          '../../../cats/services/agents/providers/agy-native/agy-native-stream-validation.js'
        );
        const plan = await prepareAgyNativeLaunch({
          catId,
          model,
          workspace: cwd,
          prompt,
          body: scope.instructions,
          profileConfig: {
            ...profile,
            enabled: true,
            carrier: 'native',
            autoApprove: !state.readOnly && autoApprove,
            allowWorkspaceWrites: !state.readOnly && profile?.allowWorkspaceWrites === true,
            homeRoot: join(state.root, 'profiles'),
            trustedWorkspaces: profile?.trustedWorkspaces ?? [cwd],
          },
          options: {
            signal: active,
            invocationId: opts.invocationId,
            auditContext: opts.auditContext,
            ...(opts.runtimeInteractionPort ? { runtimeInteractionPort: opts.runtimeInteractionPort } : {}),
            ...(opts.callbackEnv ? { callbackEnv: opts.callbackEnv } : {}),
            ...(opts.executionPreferences ? { executionPreferences: opts.executionPreferences } : {}),
            ...(opts.reasoningEffortOverride !== undefined
              ? { reasoningEffortOverride: opts.reasoningEffortOverride }
              : {}),
            ...(opts.frozenL0Input ? { frozenL0Input: opts.frozenL0Input } : {}),
            ...(state.managedAccount && selected ? { agyAccount: selected } : {}),
            sessionId: state.native?.cliSessionId ?? scope.nativeSessionId,
            nativeSessionBinding: state.native,
            ...(state.readOnly
              ? { toolExecutionPolicy: { mode: 'read_only' as const, replayDeniedToolNames: [] } }
              : opts.toolExecutionPolicy
                ? { toolExecutionPolicy: opts.toolExecutionPolicy }
                : {}),
          },
        });
        try {
          await opts.beforeProviderLaunch?.(plan.preparedRequest);
          const run = createAgentAdapterNativeProcess(() => ({
            ...plan.cliOptions,
            onFailure: scope.recordNativeExitDetail,
            assertLaunchCurrent: async () => {
              active.throwIfAborted();
              readAccount();
              if ((await realpath(scope.cwd)) !== cwd) throw new Error('AGY workspace changed');
            },
          }));
          const stream = await run(input, active);
          let bound: string | undefined;
          for await (const frame of stream) {
            if (frame.kind === 'record') {
              const record = readAgyNativeEnvelope(frame.value);
              if (record.event === 'init') {
                bound = verifiedInitSessionId(
                  record,
                  {
                    sessionId: scope.nativeSessionId,
                    agentName: plan.agentName,
                    spawnCwd: plan.cliOptions.cwd,
                    model: plan.effectiveModel,
                    permissionMode: plan.permissionMode,
                  },
                  bound !== undefined,
                );
                if (!nativeId.test(bound)) throw new Error('Invalid AGY conversation ID');
                await plan.bindSession(bound);
                const dir = join(state.root, 'bindings');
                await mkdir(dir, { recursive: true, mode: 0o700 });
                await writeFile(join(dir, createHash('sha256').update(bound).digest('hex')), plan.binding.l0Hash, {
                  mode: 0o600,
                });
                state.native = { ...plan.binding, cliSessionId: bound };
                scope.recordNativeBinding?.(state.native);
              } else if (record.event === 'result') verifyAgyNativeResult(record, bound ?? null);
            }
            yield frame;
          }
        } finally {
          await plan.disposeCredentials?.();
        }
      })();
    },
  };
}
