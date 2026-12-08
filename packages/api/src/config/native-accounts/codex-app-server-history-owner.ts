import { createAgentSessionBindings } from '../../domains/plugin/declared/agent-adapter/agent-session-bindings.js';

export const codexV2OAuthNativeId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const codexV2OAuthBindings = createAgentSessionBindings('codex-v2-oauth-bindings', codexV2OAuthNativeId);
