import type { InvocationCredentialValues } from '@cat-cafe/mcp-server/dist/tools/invocation-auth.js';
import { createWatcherNativeBridge } from '@cat-cafe/mcp-server/dist/watcher-native-bridge.js';
import { WATCHER_TOOL_ROUTES } from '../../../cats/services/agents/invocation/WatcherToolTicket.js';

// The panel callback routes remain the final authority for each read or effect.
const panelToolNames = Object.freeze([
  ...Object.keys(WATCHER_TOOL_ROUTES),
  'cat_cafe_feat_index',
  'cat_cafe_get_custody_events',
  'cat_cafe_get_recall_metrics',
  'cat_cafe_get_thread_cats',
  'cat_cafe_get_thread_metadata',
  'cat_cafe_get_workflow_sop',
  'cat_cafe_list_labels',
  'cat_cafe_list_tasks',
  'cat_cafe_list_threads',
  'cat_cafe_read_entrusted_work',
]);

export interface PanelWatcherRunPort {
  readonly tools: readonly { name: string; description?: string; inputSchema: unknown }[];
  callTool(tool: string, args: unknown, callId: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

export async function openWatcherPanelTools(
  credentials: InvocationCredentialValues,
  contribution?: import('@cat-cafe/mcp-server/dist/member-gateway.js').ToolsetEnv['contribution'],
): Promise<{
  readonly port: PanelWatcherRunPort;
  close(): Promise<void>;
}> {
  const seen = new Set<string>();
  const bridge = await createWatcherNativeBridge({
    credentials,
    mode: 'panel',
    contribution,
    allowedToolNames: panelToolNames,
    async admit(callId) {
      if (seen.has(callId)) return 'replayed';
      seen.add(callId);
      return 'accepted';
    },
  });
  return {
    port: {
      get tools() {
        return bridge.tools;
      },
      async callTool(tool, args, callId, signal) {
        const result = await bridge.call(tool, args, callId, signal);
        const text = Array.isArray(result.content)
          ? result.content
              .flatMap((part) => (part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
              .join('\n')
          : '';
        return {
          success: result.isError !== true,
          contentItems: [{ type: 'inputText', text: text || (result.isError === true ? 'Panel tool failed' : 'Done') }],
        };
      },
    },
    close: bridge.close,
  };
}
