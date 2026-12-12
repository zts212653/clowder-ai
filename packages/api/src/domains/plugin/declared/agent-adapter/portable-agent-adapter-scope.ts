import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { getRegisteredAcpConfig, isCatAvailable } from '../../../../config/cat-config-loader.js';
import { resolveActiveProjectRoot } from '../../../../utils/active-project-root.js';
import { sessionImplementationKey } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { resolveRuntimeMemberSessionRef } from '../agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';

type Ref = { pluginId: string; contributionId: string };
export type AccountSlot = { operator: string; ref: string; dataRoot: string };

export function agentAdapterAccountContext(ref: Ref, slot: AccountSlot) {
  const key = createHash('sha256')
    .update(JSON.stringify([slot.operator, sessionImplementationKey(ref), slot.ref]))
    .digest('hex');
  return { accountRef: slot.ref, accountHome: join(slot.dataRoot, 'agent-adapter-accounts', key) };
}

export function assertPortableMemberAccess(
  catId: string,
  ref: Ref,
  context?: AgentAdapterV2HostContext,
  profile?: { readOnly: boolean; nativeLaunch?: boolean; scopedMemberMcp?: boolean },
) {
  const role = catRegistry.tryGet(catId)?.config;
  const explicit =
    role?.agentProvider === undefined && role?.carrier === 'acp'
      ? getRegisteredAcpConfig(catId, resolveActiveProjectRoot(), { persistMigrations: false })?.agentProvider
      : role?.agentProvider;
  const legacy = profile && role ? resolveRuntimeMemberSessionRef({ ...role, agentProvider: explicit }) : undefined;
  const choice = legacy ? sessionImplementationKey(legacy) : explicit;
  if (choice !== sessionImplementationKey(ref) || !isCatAvailable(catId))
    throw new HostProviderLaunchRejected('成员尚未启用或未绑定此 Agent 插件。');
  const launch = context?.nativeLaunch;
  const unsupportedLaunch =
    launch && (!profile?.nativeLaunch || launch.unsupportedFeatures || launch.requiresDedicatedRuntime);
  const policy = context?.toolExecutionPolicy;
  const approvedPolicy =
    !policy ||
    (profile?.readOnly && policy.mode === 'read_only') ||
    (profile?.scopedMemberMcp &&
      policy.mode === 'plugin_native' &&
      policy.memberSession &&
      context?.scopedMemberLaunch);
  if (
    unsupportedLaunch ||
    !approvedPolicy ||
    (!profile &&
      (context?.executionAccount || context?.nativeFileAccount || Object.keys(context?.accountEnv ?? {}).length))
  )
    throw new HostProviderLaunchRejected('此 Agent 插件未获准使用成员的原生启动、账号或工具策略。');
}
