import { resolveEnvReferences } from '../../utils/env-references.js';

/** Invocation credentials belong to the native MCP transport, never its tool arguments. */
const TRANSPORT_KEYS = [
  'CAT_CAFE_API_URL',
  'CAT_CAFE_INVOCATION_ID',
  'CAT_CAFE_CALLBACK_TOKEN',
  'CAT_CAFE_CREDENTIAL_FILE',
  'CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE',
  'CAT_CAFE_NATIVE_CONNECTION_ID',
] as const;

export function pluginMcpEnvironment(
  server: { readonly source?: string; readonly env?: Record<string, string> },
  invocationEnvironment: Readonly<Record<string, string>>,
  referenceEnvironment?: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  const env = server.env ? resolveEnvReferences(server.env, referenceEnvironment) : undefined;
  if (server.source !== 'plugin' || !env?.CLOWDER_PLUGIN_ACTION_TOKEN) return env;
  for (const key of TRANSPORT_KEYS) {
    delete env[key];
    const value = invocationEnvironment[key];
    if (value) env[key] = value;
  }
  return env;
}
