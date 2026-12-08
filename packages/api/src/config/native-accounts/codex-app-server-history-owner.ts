import { matchesAgentAdapterSessionId } from '@clowder-ai/agent-contract';
import { createAgentSessionBindings } from '../../domains/plugin/declared/agent-adapter/agent-session-bindings.js';
import { codexAppServerSessionIdPattern } from '../../domains/plugin/declared/agent-adapter-official-clients.js';

export function isCodexAppServerNativeId(value: string) {
  return (
    codexAppServerSessionIdPattern !== undefined && matchesAgentAdapterSessionId(codexAppServerSessionIdPattern, value)
  );
}

export const codexV2OAuthBindings = createAgentSessionBindings('codex-v2-oauth-bindings', isCodexAppServerNativeId);
