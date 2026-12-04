import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import type { CatConfig, ExecutionAccountSnapshot } from '@cat-cafe/shared';
import {
  type FrozenExecutionBinding,
  freezeExecutionAccountBinding,
} from '../../cats/services/agents/invocation/execution-account-binding.js';
import type { FrozenExecutionWorkspace } from '../../cats/services/agents/invocation/execution-workspace.js';
import { captureHostExecutionBoundary } from '../../cats/services/agents/invocation/host-execution-boundary.js';
import { InvocationServiceScope } from '../../cats/services/agents/invocation/invocation-service-scope.js';
import { captureInvocationL0Input } from '../../cats/services/agents/providers/l0-input-capture.js';
import { agentServiceGeneration } from '../../cats/services/agents/registry/AgentRegistry.js';
import type { AgentService } from '../../cats/services/types.js';
import type { MemberRuntimeSnapshot, MemberSessionGrant, MemberSessionScope, PrepareMemberSession } from './types.js';

const AGY_LOCAL_LOGIN_REF = 'native:agy:local';

/** The local CLI owns sign-in. Pin its host login source without reading any credentials. */
export function scopedAgyLocalAccount(config: CatConfig, carrier?: string): ExecutionAccountSnapshot | undefined {
  if (
    config.clientId !== 'google' ||
    config.configurationSource !== 'native_tool' ||
    config.accountRef ||
    config.agyProfile?.carrier !== 'native' ||
    config.agyProfile.loginMode !== 'local' ||
    config.agyProfile.enabled !== true ||
    carrier !== 'agy_stream_json'
  )
    return undefined;
  return Object.freeze({
    accountRef: AGY_LOCAL_LOGIN_REF,
    displayName: 'AGY local sign-in',
    authType: 'oauth',
    accountRevision: createHash('sha256')
      .update(JSON.stringify([AGY_LOCAL_LOGIN_REF, homedir()]))
      .digest('hex'),
  });
}

type Input = PrepareMemberSession | MemberSessionGrant;
export interface MemberRuntimeFrame {
  readonly service: AgentService;
  readonly binding: FrozenExecutionBinding;
  readonly runtime: MemberRuntimeSnapshot;
  release(): Promise<void>;
}

/** Uses the normal account resolver in memory. Revalidation pins the original
 * grant's account, independently of changes to the member's outside default. */
export function createMemberRuntime(deps: {
  config(catId: string): CatConfig;
  service(catId: string, config: CatConfig): AgentService;
  workspace(
    input: PrepareMemberSession,
    scope: MemberSessionScope,
    config: CatConfig,
  ): Promise<FrozenExecutionWorkspace>;
}) {
  const acquire = async (value: Input, scope: MemberSessionScope): Promise<MemberRuntimeFrame> => {
    const input = structuredClone(value);
    const config = structuredClone(deps.config(input.catId));
    const services = new InvocationServiceScope();
    try {
      await scope.assertCurrent();
      const service = services.pin(deps.service(input.catId, config));
      const policy = {
        mode: 'plugin_native' as const,
        pluginInstanceId: scope.pluginInstanceId,
        contributionId: input.contributionId,
        memberSession: { sessionId: 'capability-preflight', generation: 1, executionId: 'capability-preflight' },
      };
      if (!service.supportsToolExecutionPolicy?.(policy)) throw new Error('member_native_carrier_unavailable');
      const workspace = await deps.workspace(input, scope, config);
      await scope.assertCurrent();
      if (!workspace.workingDirectory) throw new Error('member_thread_workspace_unavailable');
      const capability = service.freshnessCarrierCapability?.();
      const carrier = service.contextCapability?.().carrier === 'acp' ? 'acp' : capability?.carrier;
      const localAccount = scopedAgyLocalAccount(config, carrier);
      const stored = 'schema' in input && input.schema === 'host.member-session.v1' ? input.runtime : undefined;
      if (
        stored &&
        ((stored.account.accountRef === AGY_LOCAL_LOGIN_REF) !== Boolean(localAccount) ||
          (localAccount &&
            (stored.account.accountRevision !== localAccount.accountRevision ||
              stored.account.authType !== localAccount.authType)))
      )
        throw new Error('member_session_runtime_changed');
      const binding = freezeExecutionAccountBinding({
        catId: input.catId,
        catConfig: config,
        model: config.defaultModel,
        workspace,
        nativeAccount: localAccount
          ? undefined
          : await service.resolveScopedNativeAccount?.({
              workingDirectory: workspace.workingDirectory,
              accountRef: stored?.account.accountRef ?? input.accountSelection?.accountRef,
            }),
        accountSelection:
          stored && !localAccount
            ? {
                accountRef: stored.account.accountRef,
                authType: stored.account.authType,
                expectedRevision: stored.account.accountRevision,
              }
            : input.accountSelection,
      });
      const account = localAccount ?? binding.executionAccount;
      if (account) service.assertScopedMemberAccount?.(account);
      if (!account || !carrier || !config.clientId || !config.defaultModel)
        throw new Error('member_runtime_snapshot_unavailable');
      const executionCarrier = capability?.carrier ?? carrier;
      const providerOptions =
        executionCarrier === 'claude_agent_sdk'
          ? await service.captureInvocationOptions?.({
              toolExecutionPolicy: policy,
              workingDirectory: workspace.workingDirectory,
              accountEnv: binding.accountEnv,
              accountRef: binding.resolvedAccount?.id,
              mcpSupport: false,
            })
          : undefined;
      const implementation = service.implementationSnapshot?.() ?? {
        key: `builtin:${config.clientId}/${executionCarrier}`,
        generation: agentServiceGeneration(service),
      };
      const captured = {
        ...binding,
        executionAccount: account,
        ...(providerOptions ? { providerOptions: Object.freeze(providerOptions) } : {}),
        implementation: Object.freeze({ ...implementation }),
        sharedMcpLaunch: Object.freeze({ transport: 'stdio' }),
        frozenL0Input: captureInvocationL0Input({
          catId: input.catId,
          catConfig: config,
          model: (config.clientId === 'kimi' && binding.accountEnv?.KIMI_MODEL_NAME) || config.defaultModel,
          projection: 'scoped-member',
        }),
      };
      const prepared = Object.freeze({
        ...captured,
        hostExecutionBoundary: captureHostExecutionBoundary(captured, executionCarrier),
      });
      await scope.assertCurrent();
      const runtime: MemberRuntimeSnapshot = Object.freeze({
        clientId: config.clientId,
        model: config.defaultModel,
        carrier,
        account: Object.freeze({
          accountRef: account.accountRef,
          authType: account.authType,
          accountRevision: account.accountRevision,
        }),
      });
      return { service, binding: prepared, runtime, release: () => services.dispose() };
    } catch (error) {
      try {
        await services.dispose();
      } catch (releaseError) {
        throw new AggregateError([error, releaseError], 'member runtime preparation failed');
      }
      throw error;
    }
  };
  return {
    acquire,
    async snapshot(input: Input, scope: MemberSessionScope): Promise<MemberRuntimeSnapshot> {
      const frame = await acquire(input, scope);
      try {
        return frame.runtime;
      } finally {
        await frame.release();
      }
    },
  };
}
