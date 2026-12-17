import { type CatConfig, resolveNativeToolKey } from '@cat-cafe/shared';
import type { AcpVariantConfig } from '@clowder-ai/agent-contract';
import type { AgentRegistrationFailure } from './AgentServiceUnavailableError.js';

/** Persisted retired role identities remain readable, but cannot own a new execution. */
export function retiredAgentExecutionFailure(
  member: Pick<CatConfig, 'clientId' | 'carrier'>,
  acp: Pick<AcpVariantConfig, 'command' | 'startupArgs' | 'protocolAdapter' | 'transport'> | undefined,
): AgentRegistrationFailure | undefined {
  if (member.clientId === 'antigravity') {
    return {
      code: 'AGY_IDE_EXECUTION_RETIRED',
      message: 'AGY IDE 执行入口已退役。请在成员设置选择 Google 的 AGY Native 入口；成员身份与历史保留。',
    };
  }
  if (
    member.clientId === 'pi' ||
    member.clientId === 'catagent' ||
    (member.carrier === 'acp' &&
      acp &&
      (acp.protocolAdapter === 'icode' ||
        resolveNativeToolKey({ clientId: 'acp', acp: { command: acp.command, startupArgs: acp.startupArgs } }) ===
          'pi'))
  ) {
    return {
      code: 'AGENT_EXECUTION_RETIRED',
      message: '该成员原有的执行入口已退役。可以继续查看历史，或在成员设置选择受支持的 Agent 插件。',
    };
  }
  if (member.carrier === 'acp' && acp?.transport === 'httpstream') {
    return {
      code: 'ACP_TRANSPORT_RETIRED',
      message: 'ACP httpstream has been retired. Configure an ACP stdio transport to run this member.',
    };
  }
}
