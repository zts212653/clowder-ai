import { createCodexAppServerTransport } from '../../dist/config/native-accounts/codex-app-server-session.js';
import { setupBundledOfficialAgentRuntime } from './bundled-official-agent-runtime.js';
import { runCodexAppServerControl } from './codex-control-rpc.js';

export async function setupCodexNativeControls(t) {
  const codex = createCodexAppServerTransport();
  let dispatch;
  const runtime = await setupBundledOfficialAgentRuntime(t, ['official.agent-codex'], {
    resolveAgentAdapterV2Transport(...args) {
      const transport = codex(...args);
      if (transport && (args[1].id === 'codex' || args[1].id === 'codex-app-server'))
        dispatch = (action, params, signal, ports) =>
          args[2](action, { carrier: 'app_server', ...params }, signal, ports);
      return transport;
    },
  });
  return {
    ...runtime,
    dispatch,
    invoke(action, params, { wire, timeoutMs = 2_000, signal = new AbortController().signal, onUpdate }) {
      return dispatch(action, params, signal, {
        withControlConnection(lifetime, run, onNotification) {
          return runCodexAppServerControl(
            {
              wire,
              signal: lifetime,
              timeoutMs,
              publishReview: onUpdate,
              onNotification,
              ...(action === 'fork' ? { experimentalApi: true } : {}),
            },
            run,
          );
        },
      });
    },
  };
}
