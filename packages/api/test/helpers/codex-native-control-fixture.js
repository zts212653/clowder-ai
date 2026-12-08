import { runCodexAppServerControl } from '../../dist/domains/cats/services/agents/providers/CodexAppServerNativeRpc.js';
import { createCodexAppServerTransport } from '../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import { setupBundledOfficialAgentRuntime } from './bundled-official-agent-runtime.js';

export async function setupCodexNativeControls(t) {
  const codex = createCodexAppServerTransport();
  let dispatch;
  const runtime = await setupBundledOfficialAgentRuntime(t, ['official.agent-codex'], {
    resolveAgentAdapterV2Transport(...args) {
      const transport = codex(...args);
      if (transport && args[1].id === 'codex-app-server') dispatch = args[2];
      return transport;
    },
  });
  return {
    ...runtime,
    dispatch,
    invoke(action, params, { wire, timeoutMs = 2_000, signal = new AbortController().signal, onUpdate }) {
      return dispatch(action, params, signal, {
        withControlConnection(lifetime, run, onNotification) {
          return runCodexAppServerControl({
            wire, signal: lifetime, timeoutMs, publishReview: onUpdate, onNotification,
            ...(action === 'fork' ? { experimentalApi: true } : {}),
          }, run);
        },
      });
    },
  };
}
