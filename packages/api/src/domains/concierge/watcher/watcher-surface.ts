import { availableTools, type ToolsetEnv } from '@cat-cafe/mcp-server/dist/server-toolsets.js';
import { normalizeToolExecutionPolicy } from '../../cats/services/agents/invocation/tool-execution-policy.js';
import { WATCHER_TOOL_ROUTES as WATCHER_TOOLS } from '../../cats/services/agents/invocation/WatcherToolTicket.js';

/** This surface adds installed owner tools only. Matter storage and proposal receipts retain their own owners. */

export function watcherToolSurface(contribution?: ToolsetEnv['contribution']) {
  const tools = availableTools({ contribution }).filter((tool) => Object.hasOwn(WATCHER_TOOLS, tool.name));
  const allowedToolNames = tools.map((tool) => tool.name);
  const policy = normalizeToolExecutionPolicy({
    mode: 'watcher',
    maxToolCalls: 6,
    allowedToolNames,
    allowedCallbackRoutes: [
      'POST /api/callbacks/watcher-tool-admission',
      ...allowedToolNames.flatMap((name) => WATCHER_TOOLS[name as keyof typeof WATCHER_TOOLS]),
    ],
  });
  return {
    policy,
    tools,
    requiredTools: [] as string[],
  };
}
