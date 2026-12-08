import { join } from 'node:path';
import {
  type AgentApprovalBridge,
  startAgentApprovalBridge,
} from '../../../../../../plugin/declared/agent-adapter/agent-approval-bridge.js';

export type AgyNativeApprovalBridge = AgentApprovalBridge;

export function startAgyNativeApprovalBridge({
  runHome,
  ...input
}: Omit<Parameters<typeof startAgentApprovalBridge>[0], 'bridgeFile' | 'providerId' | 'method' | 'titlePrefix'> & {
  readonly runHome: string;
}): Promise<AgyNativeApprovalBridge> {
  return startAgentApprovalBridge({
    ...input,
    bridgeFile: join(runHome, '.gemini/config/.cat-cafe-approval-bridge.json'),
    providerId: 'agy-native',
    method: 'PreToolUse',
    titlePrefix: 'AGY 请求执行',
  });
}
