import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { catRegistry, isLocalSessionId } from '@cat-cafe/shared';
import { z } from 'zod';
import { validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { resolveCatRuntimeAccount } from '../../../../../config/cat-runtime-account.js';
import { resolveCodexAccountLaunch } from '../../../../../config/codex-account-launch.js';
import { codexGatewayCredentialVersion } from '../../../../../config/codex-execution-account.js';
import { openScopedCodexAppServerWire, readCodexLocalHistory } from '../../../../../routes/local-session-readers.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { createWindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import { captureExecutionEnvironment } from '../../../../cats/services/agents/invocation/execution-environment.js';
import type {
  captureImportedSessionBinding,
  ImportedSessionPreparation,
} from '../../../../cats/services/agents/invocation/import-execution-boundary.js';
import { asCodexAppServerRecord } from '../../../../cats/services/agents/providers/CodexAppServerEventMapper.js';
import {
  runCodexAppServerInitializedRpc,
  runCodexAppServerNativeRpc,
} from '../../../../cats/services/agents/providers/CodexAppServerNativeRpc.js';
import { requestCodexAppServerReview } from '../../../../cats/services/agents/providers/CodexAppServerReviewControl.js';
import {
  readCodexNativeStatus,
  requestCodexAppServerFork,
} from '../../../../cats/services/agents/providers/CodexAppServerStatusControl.js';
import type {
  AgentCarrierSession,
  AgentService,
  LocalSessionMetadata,
  ProviderNativeControlScope,
  ProviderNativeGoalRequest,
} from '../../../../cats/services/types.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import { matchesRuntimeOfficialAgentProvider } from '../../agent-adapter-official-clients.js';
import { resolveCodexV2Gateway } from './agent-adapter-codex-app-server-transport.js';
import { codexV2InspectedLegacyRollout, prepareCodexV2CustomImport } from './agent-adapter-codex-v2-import.js';

export { grantCodexLocalSessions } from './agent-adapter-codex-v2-import.js';

export const codexV2F322RoleRef = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';

type ImportedBinding = Awaited<ReturnType<typeof captureImportedSessionBinding>>;
type FrozenGateway = Pick<
  ImportedBinding,
  | 'catConfig'
  | 'executionAccount'
  | 'executionPreferences'
  | 'codexAccountLaunch'
  | 'resolvedAccount'
  | 'workspace'
  | 'projectRoot'
  | 'implementation'
>;

/** Workspace and account coordinates are supplied by Host execution binding, including for the read-only preview. */
export function resolveCodexV2F322Gateway(binding: FrozenGateway, durableSessionId: string) {
  const {
    catConfig,
    workspace,
    projectRoot,
    executionAccount,
    executionPreferences,
    codexAccountLaunch,
    resolvedAccount,
    implementation,
  } = binding;
  const cwd = workspace.workingDirectory;
  if (
    !catConfig ||
    !matchesRuntimeOfficialAgentProvider(catConfig.agentProvider, codexV2F322RoleRef) ||
    !implementation ||
    !matchesRuntimeOfficialAgentProvider(implementation.key, codexV2F322RoleRef) ||
    !cwd ||
    !resolvedAccount?.baseUrl ||
    !resolvedAccount.apiKey
  )
    throw new Error('Codex import has no admitted execution scope');
  return resolveCodexV2Gateway(
    {
      action: 'openSession',
      cwd,
      executionAccount,
      nativeLaunch: {
        catId: catConfig.id,
        descriptor: codexAccountLaunch,
        durableSessionId,
        projectRoot,
        credentialVersion: codexGatewayCredentialVersion(resolvedAccount.baseUrl, resolvedAccount.apiKey),
        workingDirectory: cwd,
        executionPreferences,
        reasoningEffortOverride: undefined,
        beforeProviderLaunch: undefined,
        unsupportedFeatures: Boolean(catConfig.cliConfigArgs?.length),
      },
    },
    executionPreferences?.model,
  );
}

export function isCodexAppServerHistoryImport(
  agentProvider: string | null | undefined,
  metadata: LocalSessionMetadata,
): boolean {
  const matches =
    metadata.clientId === 'openai' && matchesRuntimeOfficialAgentProvider(agentProvider, codexV2F322RoleRef);
  if (Object.hasOwn(metadata, codexV2InspectedLegacyRollout) && !matches) {
    throw new Error('Codex App Server import role changed after inspection');
  }
  return matches;
}

/** Called by the owner-authorized bind route with the exact metadata selected during native inspection. */
export async function prepareCodexV2F322Import(
  binding: ImportedBinding,
  metadata: LocalSessionMetadata,
  readCurrentImplementation: () => ImportedBinding['implementation'],
): Promise<ImportedSessionPreparation> {
  const { catConfig, implementation, hostExecutionBoundary: boundary, executionAccount } = binding;
  if (!isCodexAppServerHistoryImport(catConfig?.agentProvider, metadata) || !catConfig) return boundary;
  const { sessionId } = metadata;
  const source = (metadata as LocalSessionMetadata & { [codexV2InspectedLegacyRollout]?: string })[
    codexV2InspectedLegacyRollout
  ];
  if (
    !source ||
    !implementation ||
    !matchesRuntimeOfficialAgentProvider(implementation.key, codexV2F322RoleRef) ||
    !matchesRuntimeOfficialAgentProvider(boundary.implementationKey, codexV2F322RoleRef) ||
    !executionAccount ||
    boundary.accountRef !== executionAccount.accountRef
  )
    throw new Error('Codex import has no admitted execution scope');

  const gateway = resolveCodexV2F322Gateway(binding, sessionId);
  const cwd = await realpath(gateway.workingDirectory);
  if (!pathsEqual(await realpath(metadata.projectPath), cwd)) throw new Error('Codex import workspace changed');

  return {
    boundary,
    async prepareNativeHistory(record, assertOwner) {
      if (record.catId !== catConfig.id || record.cliSessionId !== sessionId)
        throw new Error('Codex import no longer owns the selected native session');
      const assertCurrent = async () => {
        await assertOwner();
        const current = readCurrentImplementation();
        if (current?.key !== implementation.key || current.generation !== implementation.generation)
          throw new Error('Codex import session adapter changed');
      };
      const ready =
        record.externalImport?.cliSessionId === sessionId &&
        record.externalImport.clientId === 'openai' &&
        pathsEqual(record.externalImport.projectPath, cwd);
      await prepareCodexV2CustomImport({
        sessionId,
        source,
        ready,
        assertOwner: assertCurrent,
        readGateway: () => resolveCodexV2F322Gateway(binding, record.id),
      });
    },
  };
}

export function codexNativeStatusFor(catId: string): AgentService['requestNativeStatus'] {
  if (catRegistry.tryGet(catId)?.config.carrier !== 'app_server') return;
  return async ({ sessionId, invocationId, timeoutMs, cwd }) => {
    const config = catRegistry.tryGet(catId)?.config;
    if (
      config?.clientId !== 'openai' ||
      config.carrier !== 'app_server' ||
      !cwd ||
      !isAbsolute(cwd) ||
      !isLocalSessionId('openai', sessionId)
    )
      throw new Error('Codex status is unavailable');
    const account = resolveCatRuntimeAccount(resolveActiveProjectRoot(), catId, 'openai', config);
    if (
      account
        ? validateRuntimeProviderBinding('openai', account, config.defaultModel)
        : !usesNativeToolConfiguration(config)
    )
      throw new Error('Codex status account is unavailable');
    return readCodexLocalHistory(config, { cwd, invocationId, timeoutMs, ...(account ? { account } : {}) }, (client) =>
      readCodexNativeStatus(client, { threadId: sessionId, cwd }),
    );
  };
}

const ref = 'plugin:official.agent-codex/codex-app-server';

type NativeControlInput = {
  sessionId: string;
  invocationId: string;
  timeoutMs: number;
  scope?: ProviderNativeControlScope;
};

async function runCodexNativeControl<T>(
  catId: string,
  { sessionId, invocationId, timeoutMs, scope }: NativeControlInput,
  run: (wire: AgentCarrierSession) => Promise<T>,
  signal = AbortSignal.timeout(timeoutMs),
): Promise<T> {
  const config = catRegistry.tryGet(catId)?.config;
  const cwd = scope?.source.workingDirectory;
  const boundary = scope?.source.hostExecutionBoundary;
  if (
    config?.clientId !== 'openai' ||
    config.carrier !== 'app_server' ||
    !scope ||
    !cwd ||
    !isAbsolute(cwd) ||
    boundary?.clientId !== 'openai' ||
    !matchesRuntimeOfficialAgentProvider(boundary.implementationKey, ref) ||
    !pathsEqual(boundary.workspaceRoot, cwd) ||
    !isLocalSessionId('openai', sessionId)
  )
    throw new Error('Codex native control has no matching session scope');
  const projectRoot = resolveActiveProjectRoot();
  const account = resolveCatRuntimeAccount(projectRoot, catId, 'openai', config);
  // Legacy and unbound desktop records do not carry both account roots. Keep them
  // readable through status/F322 without granting mutation in a different profile.
  if (
    account?.authType !== 'oauth' ||
    !account.codex ||
    account.id !== boundary.accountRef ||
    !boundary.accountStateRoot ||
    !boundary.accountOwnerRoot ||
    validateRuntimeProviderBinding('openai', account, config.defaultModel)
  )
    throw new Error('Codex native control has no matching managed account');
  const launch = resolveCodexAccountLaunch(account, {
    cwd,
    env: { ...process.env, ...captureExecutionEnvironment(config, account) },
  });
  if (
    !pathsEqual(launch.stateRoot, boundary.accountStateRoot) ||
    !pathsEqual(launch.accountOwnerRoot, boundary.accountOwnerRoot)
  )
    throw new Error('Codex native control account roots changed');

  signal.throwIfAborted();
  const job =
    process.platform === 'win32'
      ? await createWindowsProviderHostScope({
          execution: {
            executionId: invocationId,
            invocationId,
            catId,
            userId: scope.userId,
            threadId: scope.source.threadId,
          },
        })
      : undefined;
  let result: T;
  let retired: boolean;
  try {
    const wire = await openScopedCodexAppServerWire(
      config,
      { cwd, account, invocationId, timeoutMs },
      signal,
      job && { windowsHost: await job.take() },
    );
    try {
      result = await run(wire);
    } finally {
      await wire.close().catch(async () => wire.terminate?.());
    }
  } finally {
    retired = !job || (await job.close());
    if (retired) job?.clearEvidence();
  }
  if (!retired) throw new Error('Codex native control job is still retiring');
  return result;
}

type ControlObserver = (event: unknown) => boolean | Promise<boolean>;

export function requestAuthorizedCodexCompaction(
  wire: AgentCarrierSession,
  sessionId: string,
  timeoutMs: number,
  signal: AbortSignal,
  observe: ControlObserver,
): Promise<void> {
  let startRequested = false;
  let resolveTerminal!: () => void;
  let rejectTerminal!: (reason: unknown) => void;
  const terminal = new Promise<void>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });
  void terminal.catch(() => undefined);
  const report = (event: unknown) => {
    void Promise.resolve()
      .then(() => observe(event))
      .then((done) => {
        if (done === true) resolveTerminal();
      }, rejectTerminal);
  };
  return runCodexAppServerNativeRpc({
    wire,
    threadId: sessionId,
    timeoutMs,
    signal,
    onNotification(message) {
      if (!startRequested || signal.aborted) return;
      const params = asCodexAppServerRecord(message.params);
      if (params?.threadId !== sessionId) return;
      if (message.method === 'item/started' || message.method === 'item/completed') {
        const item = asCodexAppServerRecord(params.item);
        if (
          item?.type === 'contextCompaction' &&
          typeof item.id === 'string' &&
          item.id.length <= 160 &&
          typeof params.turnId === 'string' &&
          params.turnId.length <= 160
        )
          report({ kind: 'compaction', threadId: sessionId, turnId: params.turnId, itemId: item.id });
      }
      if (message.method === 'turn/completed') {
        const turn = asCodexAppServerRecord(params.turn);
        if (
          typeof turn?.id === 'string' &&
          turn.id.length <= 160 &&
          typeof turn.status === 'string' &&
          turn.status.length <= 40
        )
          report({ kind: 'settled', threadId: sessionId, turnId: turn.id, status: turn.status });
      }
    },
    async run(client) {
      startRequested = true;
      await client.request('thread/compact/start', { threadId: sessionId });
      await terminal;
    },
  }).catch((error: unknown) => {
    if (error instanceof Error) {
      if (error.name === 'TimeoutError' || error.message === 'authoritative_native_rpc_timeout')
        throw new Error('authoritative_compaction_observation_timeout');
      if (error.message === 'authoritative_native_rpc_rejoin_mismatch')
        throw new Error('authoritative_compaction_rejoin_mismatch');
      if (error.message === 'authoritative_native_rpc_stream_closed')
        throw new Error('authoritative_compaction_stream_closed');
    }
    throw error;
  });
}

const compactionReceipt = z.object({
  eventId: z.string().min(1).max(500),
  runtimeSessionId: z.string(),
  evidenceRef: z.string().min(1).max(500),
});

const capabilityReceipt = z.object({
  availability: z.enum(['live', 'degraded', 'unavailable']),
  providerVersion: z.string().max(160),
  observedAt: z.string().datetime(),
  artifacts: z
    .array(
      z.object({
        id: z.string().max(160),
        kind: z.literal('skill'),
        name: z.string().max(160),
        description: z.string().max(500),
        sourceLocator: z.string().max(2_000),
        trustLevel: z.enum(['official', 'community']),
        publisher: z.literal('Codex provider'),
        lifecycle: z.object({ installed: z.literal(true), enabled: z.boolean(), maturity: z.literal('stable') }),
      }),
    )
    .max(400),
  issues: z.array(z.string().max(200)).max(20),
});

export function readAuthorizedCodexSkills(
  wire: AgentCarrierSession,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  return runCodexAppServerInitializedRpc({
    wire,
    timeoutMs,
    signal,
    async run(client, initialized) {
      const userAgent = asCodexAppServerRecord(initialized)?.userAgent;
      const providerVersion = typeof userAgent === 'string' ? userAgent.match(/\b\d+\.\d+\.\d+\b/)?.[0] : undefined;
      const response = await client.request('skills/list', { cwds: [cwd], forceReload: false }).then(
        (raw) => ({ data: asCodexAppServerRecord(raw)?.data }),
        () => undefined,
      );
      const visibleText = (value: unknown, limit: number) =>
        typeof value === 'string'
          ? value
              .replace(/[\u0000-\u001f\u007f]/g, ' ')
              .trim()
              .slice(0, limit)
          : undefined;
      let remaining = 400;
      const data = Array.isArray(response?.data)
        ? response.data.slice(0, 21).map((raw) => {
            const group = asCodexAppServerRecord(raw);
            if (!group) return null;
            const { skills, errors } = group;
            const limit = remaining;
            if (Array.isArray(skills)) remaining = Math.max(0, remaining - skills.length);
            return {
              errors: Array.isArray(errors) ? (errors.length > 0 ? [null] : []) : undefined,
              skills: Array.isArray(skills)
                ? skills.slice(0, limit + 1).map((rawSkill) => {
                    const skill = asCodexAppServerRecord(rawSkill);
                    if (!skill) return null;
                    return {
                      name: typeof skill.name === 'string' ? skill.name.slice(0, 65_536) : undefined,
                      scope: visibleText(skill.scope, 32),
                      description: visibleText(skill.description, 500),
                      enabled: skill.enabled === true,
                    };
                  })
                : undefined,
            };
          })
        : undefined;
      return {
        providerVersion: providerVersion?.slice(0, 160) ?? 'unknown',
        skillsAvailable: Boolean(response),
        skills: { data },
      };
    },
  });
}

const goalFields = z.object({
  objective: z.string().max(4_000),
  status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']),
  tokenBudget: z.number().nullable(),
  tokensUsed: z.number(),
  timeUsedSeconds: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const goalReceipt = z.object({
  action: z.enum(['set', 'get', 'clear']),
  runtimeSessionId: z.string(),
  goal: goalFields.nullable(),
});
const goalReply = z.object({
  cleared: z.boolean().optional(),
  goal: goalFields
    .extend({
      threadId: z.string(),
      tokenBudget: z.number().nullable().catch(null),
      tokensUsed: z.number().catch(0),
      timeUsedSeconds: z.number().catch(0),
    })
    .nullable()
    .optional(),
});

export async function readAuthorizedCodexGoal(
  wire: AgentCarrierSession,
  sessionId: string,
  request: ProviderNativeGoalRequest,
  timeoutMs: number,
  signal: AbortSignal,
) {
  return runCodexAppServerNativeRpc({
    wire,
    threadId: sessionId,
    timeoutMs,
    signal,
    async run(client) {
      const params =
        request.action === 'set'
          ? {
              threadId: sessionId,
              objective: request.objective,
              status: request.status,
              ...(request.tokenBudget === undefined ? {} : { tokenBudget: request.tokenBudget }),
            }
          : { threadId: sessionId };
      const response = goalReply.safeParse(await client.request(`thread/goal/${request.action}`, params));
      if (!response.success || (response.data.goal && response.data.goal.threadId !== sessionId))
        throw new Error('authoritative_native_goal_response_invalid');
      return response.data;
    },
  });
}

export function codexNativeControlsFor(
  catId: string,
  invokeModule: Parameters<ResolveAgentAdapterV2Transport>[2],
): Pick<
  AgentService,
  | 'requestNativeStatus'
  | 'requestNativeCompaction'
  | 'requestNativeFork'
  | 'requestNativeReview'
  | 'requestNativeGoal'
  | 'requestNativeCapabilitySource'
> {
  const dispatch = async <Result>(
    operation: 'goal' | 'compact' | 'capabilitySource',
    input: NativeControlInput,
    params: { sessionId: string; action?: ProviderNativeGoalRequest['action'] },
    receipt: z.ZodType<Result>,
    run: (wire: AgentCarrierSession, signal: AbortSignal, observe?: ControlObserver) => Promise<unknown>,
  ): Promise<Result> => {
    const finished = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(input.timeoutMs), finished.signal]);
    let control: Promise<unknown> | undefined;
    try {
      const result = receipt.parse(
        await invokeModule(operation, params, signal, {
          executeControl(requested, observe) {
            if (control) throw new Error('authoritative_native_control_already_dispatched');
            control = runCodexNativeControl(catId, input, (wire) => run(wire, requested, observe), requested);
            return control;
          },
        }),
      );
      if (!control) throw new Error('authoritative_native_control_not_dispatched');
      await control;
      signal.throwIfAborted();
      return result;
    } finally {
      finished.abort();
      await control?.catch(() => undefined);
    }
  };
  return {
    requestNativeStatus: codexNativeStatusFor(catId),
    requestNativeCapabilitySource: async ({ scope, sessionId, cwd, invocationId, timeoutMs }) => {
      const unavailable = {
        availability: 'unavailable' as const,
        providerVersion: 'unknown',
        observedAt: new Date().toISOString(),
        artifacts: [],
        issues: ['Codex scoped skills inventory is unavailable'],
      };
      const workspace = scope?.source.workingDirectory;
      if (!workspace || !sessionId || !pathsEqual(cwd, workspace)) return unavailable;
      return dispatch(
        'capabilitySource',
        { invocationId, timeoutMs, scope, sessionId },
        { sessionId },
        capabilityReceipt,
        (wire, signal) => readAuthorizedCodexSkills(wire, workspace, timeoutMs, signal),
      ).catch(() => unavailable);
    },
    async requestNativeCompaction(input) {
      const { sessionId, timeoutMs } = input;
      const event = await dispatch('compact', input, { sessionId }, compactionReceipt, (wire, signal, observe) => {
        if (!observe) throw new Error('authoritative_compaction_observer_unavailable');
        return requestAuthorizedCodexCompaction(wire, sessionId, timeoutMs, signal, observe);
      });
      if (event.runtimeSessionId !== sessionId) throw new Error('authoritative_compaction_scope_unavailable');
      await input.onObserved?.(event);
      return event;
    },
    requestNativeFork: async (input) => {
      const sourceCwd = input.scope?.source.workingDirectory;
      const targetCwd = input.scope?.target.workingDirectory;
      if (!sourceCwd || !targetCwd || !isAbsolute(targetCwd) || !pathsEqual(sourceCwd, targetCwd))
        throw new Error('Codex native fork target has a different workspace');
      return runCodexNativeControl(catId, input, (wire) =>
        requestCodexAppServerFork({
          wire,
          threadId: input.sessionId,
          timeoutMs: input.timeoutMs,
        }),
      );
    },
    requestNativeReview: (input) =>
      runCodexNativeControl(catId, input, (wire) =>
        requestCodexAppServerReview({
          wire,
          threadId: input.sessionId,
          timeoutMs: input.timeoutMs,
          request: input.request,
          onUpdate: input.onUpdate,
        }),
      ),
    async requestNativeGoal(input) {
      const { sessionId, request, timeoutMs } = input;
      const result = await dispatch('goal', input, { sessionId, action: request.action }, goalReceipt, (wire, signal) =>
        readAuthorizedCodexGoal(wire, sessionId, request, timeoutMs, signal),
      );
      if (
        result.action !== request.action ||
        result.runtimeSessionId !== sessionId ||
        (request.action === 'set' && result.goal === null) ||
        (request.action === 'clear' && result.goal !== null)
      )
        throw new Error('authoritative_native_goal_response_invalid');
      return result;
    },
  };
}
