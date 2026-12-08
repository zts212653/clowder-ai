import type { McpServerDescriptor } from '@cat-cafe/shared';
import { HostProviderLaunchRejected } from '../../../domains/cats/services/agents/session-contract/types.js';
import { bindManagedMcpStdioConfig, materializeMemberHttpMcp } from '../managed-mcp-config.js';
import { MCP_CALLBACK_ENV_KEYS, MCP_SESSION_ENV_KEYS } from '../mcp-constants.js';
import { bindPluginMcpEnvironment } from '../plugin-mcp-environment.js';

/** Bind only the current invocation to previously resolved member servers. */
export function prepareNativeMemberMcpSources(
  plan: {
    readonly available: boolean;
    readonly allowedWorkspaceDirs: string;
    readonly servers: readonly (McpServerDescriptor & { readonly catCafe: boolean; readonly plugin: boolean })[];
  },
  callback: Readonly<Record<string, string>>,
) {
  const sources: Record<string, Record<string, unknown>> = Object.create(null);
  if (!plan.available) return sources;
  const env = { ...callback };
  if (env.CAT_CAFE_CREDENTIAL_FILE) delete env.CAT_CAFE_CALLBACK_TOKEN;
  for (const server of plan.servers) {
    if (!server.enabled) {
      sources[server.name] =
        server.transport === 'streamableHttp' && server.url
          ? { url: server.url, enabled: false }
          : { command: 'echo', args: ['disabled-shim'], enabled: false };
      continue;
    }
    if (server.transport === 'streamableHttp' && server.url) {
      sources[server.name] = { url: server.url, enabled: true };
      continue;
    }
    if (!server.command) continue;
    const credentials = server.catCafe
      ? {
          ALLOWED_WORKSPACE_DIRS: plan.allowedWorkspaceDirs,
          ...Object.fromEntries(
            [...MCP_CALLBACK_ENV_KEYS, ...MCP_SESSION_ENV_KEYS].flatMap((key) => (env[key] ? [[key, env[key]]] : [])),
          ),
        }
      : server.plugin
        ? bindPluginMcpEnvironment(server.env ?? {}, env)
        : server.env;
    sources[server.name] = bindManagedMcpStdioConfig(
      {
        command: server.command,
        args: server.args ?? [],
        ...(credentials ? { env: credentials } : {}),
        ...(server.workingDir ? { cwd: server.workingDir } : {}),
        ...(server.catCafe ? { default_tools_approval_mode: 'approve' } : {}),
        enabled: true,
      },
      env,
    );
  }
  return sources;
}

/** Materialize the current member's HTTP gateway without passing external authorization to a native client. */
export async function prepareMemberSharedHttpMcp(
  plan: Parameters<typeof prepareNativeMemberMcpSources>[0],
  callback: Parameters<typeof prepareNativeMemberMcpSources>[1],
) {
  if (
    plan.servers.some(
      ({ enabled, transport, headers }) =>
        enabled &&
        transport === 'streamableHttp' &&
        Object.entries(headers ?? {}).some(
          ([key, value]) => key.toLowerCase() === 'authorization' && /^Bearer\s+.+/i.test(value),
        ),
    )
  )
    throw new HostProviderLaunchRejected('external bearer MCP is outside the current grant');
  const servers = await materializeMemberHttpMcp(
    {
      'cat-cafe': { command: 'echo', args: ['legacy-shim'], enabled: false },
      ...prepareNativeMemberMcpSources(plan, callback),
    },
    callback,
  );
  const policy: { name: string; approvalMode: string; scopedGateway: boolean }[] = [];
  const credentials: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (server.enabled === false) continue;
    const origin = new URL(callback.CAT_CAFE_API_URL ?? '');
    const target = typeof server.url === 'string' ? new URL(server.url) : undefined;
    const headers = server.headers as Record<string, unknown> | undefined;
    if (
      !target ||
      target.origin !== origin.origin ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
      target.pathname !== '/api/member-mcp/mcp' ||
      typeof headers?.['x-callback-token'] !== 'string'
    )
      throw new HostProviderLaunchRejected('MCP server is outside the admitted Host member gateway');
    policy.push({ name, approvalMode: 'approve', scopedGateway: true });
    credentials.push(...Object.values(headers).filter((value): value is string => typeof value === 'string'));
  }
  return { servers, policy, credentials };
}
