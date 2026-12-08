import {
  bindManagedMcpStdioConfig,
  materializeNativeMcpHttp,
} from '../../../../../../config/capabilities/managed-mcp-config.js';
import { bindPluginMcpEnvironment } from '../../../../../../config/capabilities/plugin-mcp-environment.js';
import { resolveEnvReferences } from '../../../../../../utils/env-references.js';
import type { AgentServiceOptions } from '../../../types.js';
/**
 * Per-invocation MCP server env materialization for ACP sessions.
 *
 * Static MCP configs (from .mcp.json via acp-mcp-resolver) don't carry
 * per-invocation callback env (CAT_CAFE_API_URL, token, etc.).
 * This module merges callbackEnv into genuine installed first-party and admitted native-action servers before newSession().
 */

import type { AcpMcpServer } from './types.js';

export function currentAcpMcpServers(
  options?: Pick<AgentServiceOptions, 'frozenAcpMcpServers' | 'frozenAcpMcpCurrentness'>,
) {
  return options?.frozenAcpMcpServers?.filter(
    (server) =>
      !('hostSource' in server && server.hostSource === 'plugin') ||
      !options.frozenAcpMcpCurrentness?.some(
        ({ capabilityId, isCurrent }) => capabilityId.replaceAll(':', '__') === server.name && !isCurrent(),
      ),
  );
}

/** Resolve ordinary references before lease waits. Materialization below only binds turn authority. */
export function captureSessionMcpServers(servers: readonly AcpMcpServer[]): AcpMcpServer[] {
  const capture = (entries: { name: string; value: string }[]) =>
    Object.entries(resolveEnvReferences(Object.fromEntries(entries.map(({ name, value }) => [name, value])))).map(
      ([name, value]) => ({ name, value }),
    );
  return servers.map((source) => {
    const server = structuredClone(source);
    return 'command' in server
      ? { ...server, env: capture(server.env) }
      : { ...server, headers: capture(server.headers) };
  });
}

/** Callback env keys injected per-invocation into cat-cafe MCP servers. */
const _CALLBACK_ENV_KEYS = [
  'CAT_CAFE_API_URL',
  'CAT_CAFE_INVOCATION_ID',
  'CAT_CAFE_CALLBACK_TOKEN',
  'CAT_CAFE_THREAD_ID',
  'CAT_CAFE_USER_ID',
  'CAT_CAFE_CAT_ID',
  'CAT_CAFE_SIGNAL_USER',
  // #1092: File path for credential refresh across ACP session resume.
  'CAT_CAFE_CREDENTIAL_FILE',
  'CAT_CAFE_MCP_TRANSPORT',
] as const;

/**
 * Materialize per-invocation MCP server configs by merging callbackEnv
 * into genuine installed first-party and admitted native-action servers. Other servers pass through unchanged.
 *
 * `supportsHttpMcp` comes from the ACP client's advertised `mcpCapabilities`.
 * Shared mode normally rewrites managed cat-cafe and native/plugin servers
 * into HTTP overlays; clients that explicitly advertise no HTTP transport
 * (e.g. the Pi bridge) must keep the stdio config instead, because
 * AcpClient.filterMcpByCapabilities would drop every HTTP form and leave the
 * agent with zero MCP tools. The callback env is intentionally left on
 * `shared` so the session-scoped credential file stays authoritative across
 * turns — bindManagedMcpStdioConfig removes the frozen invocation id from a
 * persistent subprocess env, while `stdio` would keep it and fail closed once
 * the file is refreshed for the next turn.
 *
 * @returns New array (never mutates input)
 */
export async function materializeSessionMcpServers(
  baseServers: AcpMcpServer[],
  callbackEnv?: Record<string, string>,
  _credentialFileOnly = false,
  supportsHttpMcp = true,
): Promise<AcpMcpServer[]> {
  const resolved = baseServers.map((server) => {
    if (!('command' in server)) return server;
    const registered = Object.fromEntries((server.env ?? []).map((e) => [e.name, e.value]));
    const nativeActionServer = server.hostSource === 'plugin' && Boolean(registered.CLOWDER_PLUGIN_ACTION_TOKEN);
    const env = nativeActionServer ? bindPluginMcpEnvironment(registered, callbackEnv ?? {}) : registered;
    const entries = Object.entries(env ?? {}).map(([name, value]) => ({ name, value }));
    // Only the installed-entrypoint binder below may add callback authority.
    // A foreign server cannot acquire it by reusing a cat-cafe name prefix.
    const materialized = entries;
    return {
      ...server,
      env:
        nativeActionServer && Boolean(env?.CAT_CAFE_CREDENTIAL_FILE || env?.CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE)
          ? materialized.filter(
              (entry) => entry.name !== 'CAT_CAFE_INVOCATION_ID' && entry.name !== 'CAT_CAFE_CALLBACK_TOKEN',
            )
          : materialized,
    };
  });
  // Shared mode normally leaves the records alone because the member-gateway
  // rewrite replaces their transport with HTTP, and the gateway carries the
  // launch credentials in headers. A client that cannot take HTTP keeps the
  // stdio record, so it still needs the callback env bound onto it.
  const sharedHttpRewrite = callbackEnv?.CAT_CAFE_MCP_TRANSPORT === 'shared' && supportsHttpMcp;
  const records = Object.fromEntries(
    resolved.map((server) => {
      const record =
        'command' in server
          ? {
              command: server.command,
              args: server.args,
              env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
            }
          : {
              url: server.url,
              headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
              transport: server.type,
            };
      return [server.name, sharedHttpRewrite ? record : bindManagedMcpStdioConfig(record, callbackEnv)];
    }),
  );
  const native = supportsHttpMcp ? await materializeNativeMcpHttp(records, callbackEnv ?? {}) : records;
  return Object.entries(native).map(([name, record]): AcpMcpServer => {
    if (typeof record.command !== 'string')
      return {
        type: record.transport === 'sse' ? 'sse' : 'http',
        name,
        url: String(record.url),
        headers: Object.entries((record.headers ?? {}) as Record<string, string>).map(([name, value]) => ({
          name,
          value,
        })),
      };
    return {
      name,
      command: record.command,
      args: (record.args ?? []) as string[],
      env: Object.entries((record.env ?? {}) as Record<string, string>).map(([name, value]) => ({ name, value })),
    };
  });
}

/**
 * Decide whether managed cat-cafe and native/plugin MCP servers may be
 * rewritten into HTTP overlays. A falsy advertisement (undefined/null) stays
 * permissive, matching AcpClient.filterMcpByCapabilities' `if (!caps) return
 * servers`; an explicit advertisement decides (the Pi bridge declares
 * http:false).
 */
export function supportsHttpMcpTransport(capabilities?: { http?: boolean } | null): boolean {
  return !capabilities || capabilities.http === true;
}

/** Diagnostic: which callback env keys are present (no values — security). */
export function callbackEnvDiagnostic(callbackEnv?: Record<string, string>): Record<string, boolean> {
  return {
    hasApiUrl: !!callbackEnv?.CAT_CAFE_API_URL,
    hasInvocationId: !!callbackEnv?.CAT_CAFE_INVOCATION_ID,
    hasCallbackToken: !!callbackEnv?.CAT_CAFE_CALLBACK_TOKEN,
    hasThreadId: !!callbackEnv?.CAT_CAFE_THREAD_ID,
  };
}
