import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, win32 } from 'node:path';
import { type CatConfig, catRegistry, createCatId, type NativeSessionBinding } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../../../../config/account-resolver.js';
import { resolveAgyFileAccountOwner } from '../../../../config/agy-quota-identity.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { hostAgyNativeAgentName } from '../../../cats/services/agents/providers/agy-native/launch/agy-session-compatibility.js';
import { encodeAgyStreamJsonUserMessage } from '../../../cats/services/agents/providers/agy-stream-json-parser.js';
import { sessionImplementationKey } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { SessionFailure } from '../../../cats/services/agents/session-contract/types.js';
import type { ToolExecutionPolicy } from '../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { agyAdapterRef, resolveRuntimeMemberSessionRef } from '../agent-adapter-official-clients.js';
import { grantSavedAgyAcp, grantSavedAgyStdio } from './agent-adapter-agy-acp-grant.js';
import { createAgentAdapterNativeProcess } from './agent-adapter-native-process.js';
import { matchesOfficialNativeSession } from './verified-native-session-behavior.js';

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

export function supportsAgyCliToolPolicy(member: CatConfig | undefined, policy: ToolExecutionPolicy): boolean {
  if (policy.mode !== 'read_only' || member?.clientId !== 'google' || member.carrier !== 'cli') return false;
  const ref = resolveRuntimeMemberSessionRef(member);
  return ref !== undefined && sessionImplementationKey(ref) === agyAdapterRef;
}

/** The independent adapter translates stream-json. The Host owns the selected login, cwd, argv and read-only policy. */
export const grantAgentAdapterAgy: AgentAdapterRuntimeGrant = (request) => {
  const scope = request.hostSession;
  const activation = request.activationSignal;
  if (!scope || !request.catId || activation.aborted) return;
  const bundled = sessionImplementationKey(request) === agyAdapterRef && matchesOfficialNativeSession(request);
  if (bundled && request.action === 'openSession' && scope.hostOptions?.frozenAcpMcpServers?.length)
    return grantSavedAgyAcp(request);
  const occupiedMcpSession = bundled && request.action !== 'openSession' ? grantSavedAgyAcp(request) : undefined;
  const savedAcp = occupiedMcpSession ?? (bundled ? grantSavedAgyStdio(request) : grantSavedAgyAcp(request));
  if (savedAcp || scope.hostOptions?.registeredAcpLaunch?.agyProfile) return savedAcp;
  const catId = createCatId(request.catId);
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  let sessions = activations.get(activation);
  if (request.action === 'release') {
    sessions?.get(key)?.lifetime.abort();
    sessions?.delete(key);
    return;
  }
  const account = scope.executionAccount;
  const opts = scope.hostOptions;
  const toolPolicy = opts?.toolExecutionPolicy;
  const project = opts?.executionAccountProjectRoot;
  const selected = opts?.agyAccount;
  const model = opts?.executionPreferences?.model ?? scope.model;
  const isFirstPartyCli =
    opts?.executionPreferences?.clientId === 'google' &&
    (!opts.executionPreferences.carrier || opts.executionPreferences.carrier === 'cli');
  const member = isFirstPartyCli ? catRegistry.tryGet(catId)?.config : undefined;
  const saved = member?.agyProfile;
  const profile = saved?.enabled && saved.carrier === 'native' && saved.model?.trim() ? saved : undefined;
  const legacyGemini = /^gemini(?:\.(?:cmd|exe|bat|ps1))?$/i.test(win32.basename(member?.cli?.command ?? ''));
  const hasManagedAccount = Boolean(account && selected && account.authType === 'oauth');
  if (isFirstPartyCli && !profile && (saved || legacyGemini || !hasManagedAccount)) {
    if (request.action === 'openSession')
      throw new SessionFailure(
        'AGY_NATIVE_SETUP_REQUIRED',
        '旧 Gemini CLI / AGY 执行入口已退役。请在成员设置保存已登录的 AGY Native Profile、模型和权限；历史会话仍可查看。',
      );
    return;
  }
  if (
    !model ||
    !project ||
    !isAbsolute(project) ||
    !isAbsolute(scope.cwd) ||
    !opts ||
    opts.pluginNativeLaunch ||
    opts.boundedWatcher ||
    opts.liveCompanion ||
    (toolPolicy && !supportsAgyCliToolPolicy(member, toolPolicy)) ||
    opts.contentBlocks?.some((block) => block.type !== 'text') ||
    (!isFirstPartyCli &&
      (!account ||
        account.authType !== 'oauth' ||
        !selected ||
        opts.requiredTools?.length ||
        opts.cliConfigArgs?.length))
  )
    return;
  const readOnly = !isFirstPartyCli || toolPolicy?.mode === 'read_only';
  const autoApprove =
    !readOnly &&
    profile?.autoApprove === true &&
    member?.executionApproval !== 'ask_user' &&
    opts.executionPreferences?.workspaceWriteApproval !== 'ask_user';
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
            request.pluginInstanceId,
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
        const { asRecord, readAgyNativeEnvelope, verifiedInitSessionId, verifyAgyNativeResult } = await import(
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
          const { stdinInput, ...cliOptions } = plan.cliOptions;
          if (stdinInput === undefined) throw new Error('AGY launch omitted its frozen input');
          let writeInput: ((input: string) => void) | undefined;
          const assertLaunchCurrent = async () => {
            active.throwIfAborted();
            readAccount();
            if ((await realpath(scope.cwd)) !== cwd) throw new Error('AGY workspace changed');
          };
          const run = createAgentAdapterNativeProcess(() => ({
            ...cliOptions,
            onStdinReady(write) {
              writeInput = write;
            },
            onFailure: scope.recordNativeExitDetail,
            assertLaunchCurrent,
          }));
          const stream = await run(input, active);
          let bound: string | undefined;
          let terminal = false;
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
                if (!writeInput) throw new Error('AGY stdin capacity was not available after native init');
                await assertLaunchCurrent();
                await plan.bindSession(bound);
                const dir = join(state.root, 'bindings');
                await mkdir(dir, { recursive: true, mode: 0o700 });
                await writeFile(join(dir, createHash('sha256').update(bound).digest('hex')), plan.binding.l0Hash, {
                  mode: 0o600,
                });
                state.native = { ...plan.binding, cliSessionId: bound };
                scope.recordNativeBinding?.(state.native);
                await opts.beforeProviderLaunch?.(plan.preparedRequest);
                await assertLaunchCurrent();
                writeInput(stdinInput);
              } else if (record.event === 'result') {
                verifyAgyNativeResult(record, bound ?? null);
                terminal = true;
              } else if (bundled && !active.aborted && bound && !terminal && record.event === 'step_update') {
                const step = asRecord(record.step_update);
                const index = step?.step_index;
                if (
                  step?.conversation_id === bound &&
                  step.step_type === 'checkpoint' &&
                  step.state === 'DONE' &&
                  typeof index === 'number' &&
                  Number.isSafeInteger(index) &&
                  index >= 0
                )
                  scope.recordNativeCompaction?.(
                    {
                      eventId: `agy-native:${bound}:checkpoint:${index}`,
                      runtimeSessionId: bound,
                      evidenceRef: `agy_native_checkpoint:${bound}:${index}`,
                    },
                    { eventSource: 'agy_native_checkpoint', provider: 'google', carrier: 'agy_stream_json' },
                  );
              }
            }
            yield frame;
          }
        } finally {
          await plan.disposeCredentials?.();
        }
      })();
    },
  };
};
