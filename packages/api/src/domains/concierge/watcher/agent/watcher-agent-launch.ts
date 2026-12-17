import { realpath } from 'node:fs/promises';
import type { CliExecutionOwnerRef } from '../../../../utils/cli-process-ownership.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { agentProfileKey } from '../../../plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { matchesAgentCallbackOwner } from '../../../plugin/declared/agent-adapter/launch/agent-opening-process.js';
import type { AgentAdapterV2HostContext } from '../../../plugin/declared/agent-adapter-session-provider.js';
import { ownerSystemThreadId } from '../../../plugin/host-surface/conversation/owner-system-thread.js';

type PreparedRequest = NonNullable<AgentAdapterV2HostContext['nativeLaunch']>['beforeProviderLaunch'];

export async function readWatcherAgentLaunch<
  Account extends { scope: { cwd: string; key: string; beforeProviderLaunch?: PreparedRequest } },
>(
  context: AgentAdapterV2HostContext | undefined,
  owner: CliExecutionOwnerRef,
  readAccount: (context: AgentAdapterV2HostContext) => Promise<Account>,
) {
  const launch = context?.nativeLaunch;
  const watcher = launch?.watcher;
  const curation = launch?.memoryCuration;
  const mode = curation?.purpose ?? watcher?.mode;
  const audit = (curation ?? watcher)?.audit;
  const callback = (curation ?? watcher)?.callbackEnv;
  if (
    !context ||
    !mode ||
    !launch?.assertSessionBindingCurrent ||
    !launch.projectRoot ||
    !launch.durableSessionId ||
    launch.unsupportedFeatures ||
    (curation
      ? watcher ||
        (mode !== 'summarize' && mode !== 'recall') ||
        context.toolExecutionPolicy?.mode !== 'read_only' ||
        owner.threadId !== ownerSystemThreadId(owner.userId, 'memory_ops') ||
        !launch.codexOrdinary ||
        launch.codexOrdinary.interactionPort ||
        launch.codexOrdinary.mcp
      : context.toolExecutionPolicy?.mode !== watcher?.mode) ||
    (watcher?.mode === 'watcher' && (!watcher.bounded || Boolean(watcher.panel))) ||
    (watcher?.mode === 'watcher_panel' && (Boolean(watcher.bounded) || !watcher.panel)) ||
    launch.catId !== owner.catId ||
    !matchesAgentCallbackOwner(owner, context.invocationId, audit, callback)
  )
    throw new HostProviderLaunchRejected(
      'background invocation does not own the saved account, workspace and Windows Job',
    );
  await launch.assertSessionBindingCurrent();
  const account = await readAccount({ ...context, toolExecutionPolicy: undefined });
  const projectRoot = await realpath(launch.projectRoot);
  const { cwd, beforeProviderLaunch } = account.scope;
  const key = agentProfileKey([mode, account.scope.key, projectRoot, launch.durableSessionId]);
  return {
    cwd,
    key,
    beforeProviderLaunch,
    mode,
    account,
  };
}
