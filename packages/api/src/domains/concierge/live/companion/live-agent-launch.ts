import type { CliExecutionOwnerRef } from '../../../../utils/cli-process-ownership.js';
import { asJsonRecord } from '../../../../utils/json-record.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { matchesAgentCallbackOwner } from '../../../plugin/declared/agent-adapter/launch/agent-opening-process.js';
import type { AgentAdapterV2HostContext } from '../../../plugin/declared/agent-adapter-session-provider.js';

export async function readLiveAgentLaunch(context: AgentAdapterV2HostContext | undefined, owner: CliExecutionOwnerRef) {
  const launch = context?.nativeLaunch;
  const live = launch?.live;
  const { audit, callbackEnv } = live ?? {};
  if (
    !launch?.codexOrdinary ||
    launch.watcher ||
    launch.memoryCuration ||
    !launch.assertSessionBindingCurrent ||
    !live?.call.configure ||
    !callbackEnv?.CAT_CAFE_CALLBACK_TOKEN ||
    !matchesAgentCallbackOwner(owner, context?.invocationId, audit, callbackEnv)
  )
    throw new HostProviderLaunchRejected('Live invocation does not own the saved account, workspace and Windows Job');
  live.call.startupSignal?.throwIfAborted();
  await launch.assertSessionBindingCurrent();
  return { live, callbackEnv };
}

export async function prepareLiveAgentLaunch(
  { live, callbackEnv }: Awaited<ReturnType<typeof readLiveAgentLaunch>>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const configured = await live.call.configure?.(callbackEnv);
  if (!configured) throw new HostProviderLaunchRejected('Live MCP configuration unavailable');
  const servers = asJsonRecord(configured.mcp_servers) ?? {};
  live.call.startupSignal?.throwIfAborted();
  signal.throwIfAborted();
  return { configured: { ...configured, mcp_servers: servers }, liveMcpServers: Object.keys(servers) };
}
