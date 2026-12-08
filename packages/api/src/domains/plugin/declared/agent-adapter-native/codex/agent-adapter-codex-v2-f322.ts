import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { catRegistry, isLocalSessionId } from '@cat-cafe/shared';
import {
  type AgentAdapterControlProcess,
  type AgentAdapterReviewSnapshot,
  agentAdapterReviewSnapshot,
} from '@clowder-ai/agent-contract';
import { z } from 'zod';
import { validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { resolveCatRuntimeAccount } from '../../../../../config/cat-runtime-account.js';
import { resolveCodexAccountLaunch } from '../../../../../config/codex-account-launch.js';
import { codexGatewayCredentialVersion } from '../../../../../config/codex-execution-account.js';
import { withScopedCodexControlProcess } from '../../../../../routes/local-session-readers.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import {
  createWindowsProviderHostScope,
  withWindowsProviderHostScope,
} from '../../../../../utils/windows-provider-host.js';
import { captureExecutionEnvironment } from '../../../../cats/services/agents/invocation/execution-environment.js';
import type {
  captureImportedSessionBinding,
  ImportedSessionPreparation,
} from '../../../../cats/services/agents/invocation/import-execution-boundary.js';
import type {
  AgentService,
  LocalSessionMetadata,
  ProviderNativeControlScope,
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

const ref = 'plugin:official.agent-codex/codex-app-server';

const rateWindow = z.object({ usedPercent: z.number(), resetsAt: z.number().nullable() });
const statusReason = z.enum(['provider_request_failed', 'invalid_response']);
const statusFields = {
  thread: {
    status: z.enum(['notLoaded', 'idle', 'systemError', 'active']),
    canAcceptDirectInput: z.boolean().nullable(),
  },
  capabilities: { imageGeneration: z.boolean(), namespaceTools: z.boolean(), webSearch: z.boolean() },
  permissionProfiles: { activeId: z.null(), profiles: z.array(z.object({ id: z.string(), allowed: z.boolean() })) },
  account: {
    authenticated: z.boolean(),
    kind: z.enum(['apiKey', 'chatgpt', 'amazonBedrock']).optional(),
    plan: z.string().optional(),
  },
  rateLimits: { primary: rateWindow.nullable(), secondary: rateWindow.nullable(), reachedType: z.string().nullable() },
  nativeThreadList: { count: z.number().int().nonnegative(), boundThreadPresent: z.boolean(), hasMore: z.boolean() },
};
const availableStatus = <Shape extends z.ZodRawShape>(fields: Shape) =>
  z.union([
    z.object({ ...fields, availability: z.literal('available') }),
    z.object({ availability: z.literal('unavailable'), reason: statusReason }),
  ]);
const statusReceipt = z.object({
  runtimeSessionId: z.string(),
  source: z.literal('codex_app_server'),
  observedAt: z.number(),
  thread: availableStatus(statusFields.thread),
  capabilities: availableStatus(statusFields.capabilities),
  permissionProfiles: availableStatus(statusFields.permissionProfiles),
  account: availableStatus(statusFields.account),
  rateLimits: availableStatus(statusFields.rateLimits),
  nativeThreadList: availableStatus(statusFields.nativeThreadList),
});
const forkReceipt = z.object({
  sourceRuntimeSessionId: z.string(),
  forkedRuntimeSessionId: z.string().min(1),
  source: z.literal('codex_app_server'),
  observedAt: z.number(),
});

type NativeControlInput = {
  sessionId: string;
  invocationId: string;
  timeoutMs: number;
  scope?: ProviderNativeControlScope;
};
type DeclaredProcess = Parameters<typeof withScopedCodexControlProcess>[2];

async function runCodexNativeControl<T>(
  catId: string,
  { sessionId, invocationId, timeoutMs, scope }: NativeControlInput,
  declared: DeclaredProcess,
  signal: AbortSignal,
  run: (control: AgentAdapterControlProcess) => Promise<T>,
  publishReview?: AgentAdapterControlProcess['publishReview'],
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
    result = await withWindowsProviderHostScope(job, () =>
      withScopedCodexControlProcess(
        config,
        { cwd, account, invocationId, timeoutMs },
        declared,
        signal,
        run,
        publishReview,
      ),
    );
  } finally {
    retired = !job || (await job.close());
    if (retired) job?.clearEvidence();
  }
  if (!retired) throw new Error('Codex native control job is still retiring');
  return result;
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
export function codexNativeControlsFor(
  catId: string,
  invokeModule: Parameters<ResolveAgentAdapterV2Transport>[2],
  declared: DeclaredProcess,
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
    operation: 'goal' | 'compact' | 'capabilitySource' | 'status' | 'fork' | 'review',
    timeoutMs: number,
    params: { sessionId: string; cwd?: string; request?: unknown },
    receipt: z.ZodType<Result>,
    ownConnection: <Value>(
      signal: AbortSignal,
      use: (control: AgentAdapterControlProcess) => Promise<Value>,
      publishReview?: AgentAdapterControlProcess['publishReview'],
    ) => Promise<Value>,
    publishReview?: (review: AgentAdapterReviewSnapshot) => void | Promise<void>,
  ): Promise<Result> => {
    const finished = new AbortController();
    const lifetime = AbortSignal.any([AbortSignal.timeout(timeoutMs), finished.signal]);
    let control: Promise<unknown> | undefined;
    try {
      const result = receipt.parse(
        await invokeModule(operation, params, lifetime, {
          async withControlProcess(requested, run) {
            if (control) throw new Error('authoritative_native_control_already_dispatched');
            const signal = AbortSignal.any([requested, lifetime]);
            const operationResult = ownConnection(
              signal,
              run,
              publishReview &&
                (async (update) => {
                  signal.throwIfAborted();
                  await publishReview(agentAdapterReviewSnapshot.parse(update));
                }),
            );
            control = operationResult;
            return operationResult;
          },
        }),
      );
      if (!control) throw new Error('authoritative_native_control_not_dispatched');
      await control;
      lifetime.throwIfAborted();
      return result;
    } finally {
      finished.abort();
      await control?.catch(() => undefined);
    }
  };

  const own =
    (input: NativeControlInput) =>
    <Value>(
      signal: AbortSignal,
      use: (control: AgentAdapterControlProcess) => Promise<Value>,
      publishReview?: AgentAdapterControlProcess['publishReview'],
    ) =>
      runCodexNativeControl(catId, input, declared, signal, use, publishReview);
  return {
    requestNativeStatus:
      catRegistry.tryGet(catId)?.config.carrier === 'app_server'
        ? async (input) => {
            const { cwd, sessionId, timeoutMs, invocationId } = input;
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
            return dispatch('status', timeoutMs, { sessionId, cwd }, statusReceipt, (signal, use) =>
              withScopedCodexControlProcess(
                config,
                { cwd, invocationId, timeoutMs, ...(account ? { account } : {}) },
                declared,
                signal,
                use,
              ),
            );
          }
        : undefined,
    requestNativeCapabilitySource: async (input) => {
      const { scope, sessionId, cwd, timeoutMs } = input;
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
        timeoutMs,
        { sessionId, cwd: workspace },
        capabilityReceipt,
        own({ ...input, sessionId }),
      ).catch(() => unavailable);
    },
    async requestNativeCompaction(input) {
      const { sessionId, timeoutMs } = input;
      const event = await dispatch('compact', timeoutMs, { sessionId }, compactionReceipt, own(input));
      await input.onObserved?.(event);
      return event;
    },
    requestNativeFork: async (input) => {
      const sourceCwd = input.scope?.source.workingDirectory;
      const targetCwd = input.scope?.target.workingDirectory;
      if (!sourceCwd || !targetCwd || !isAbsolute(targetCwd) || !pathsEqual(sourceCwd, targetCwd))
        throw new Error('Codex native fork target has a different workspace');
      const { sessionId, timeoutMs } = input;
      return dispatch('fork', timeoutMs, { sessionId }, forkReceipt, own(input));
    },
    async requestNativeReview(input) {
      const { sessionId, timeoutMs, request, onUpdate } = input;
      return dispatch('review', timeoutMs, { sessionId, request }, agentAdapterReviewSnapshot, own(input), onUpdate);
    },
    async requestNativeGoal(input) {
      const { sessionId, request, timeoutMs } = input;
      return dispatch('goal', timeoutMs, { sessionId, request }, goalReceipt, own(input));
    },
  };
}
