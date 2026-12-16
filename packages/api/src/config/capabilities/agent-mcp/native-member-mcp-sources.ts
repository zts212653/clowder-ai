import type { McpServerDescriptor } from '@cat-cafe/shared';
import { HostProviderLaunchRejected } from '../../../domains/cats/services/agents/session-contract/types.js';
import { loadMcpClient, loadMcpHttp, loadMcpTypes } from '../../../utils/lazy-mcp-sdk.js';
import { invocationPluginMcpHttpPaths, recordInvocationPluginMcpIssue } from '../invocation-plugin-mcp-view.js';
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
  invocationId?: string,
  signal?: AbortSignal,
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
  const sources = {
    'cat-cafe': { command: 'echo', args: ['legacy-shim'], enabled: false },
    ...prepareNativeMemberMcpSources(plan, callback),
  };
  // Only the verified activation projection may nominate a plugin for shared HTTP admission.
  const disabledPluginNames = new Set<string>();
  const approvedPluginPaths = invocationPluginMcpHttpPaths(sources, (name, reason) => {
    // A verified optional activation can lose its shared factory. Never forward its stdio fallback to this client.
    disabledPluginNames.add(name);
    recordInvocationPluginMcpIssue(name, reason);
  });
  const servers = await materializeMemberHttpMcp(sources, callback);
  const policy: { name: string; approvalMode: string; scopedGateway: boolean; toolNames?: string[] }[] = [];
  const credentials: string[] = [];
  const plugins: Promise<void>[] = [];
  const mcpTimeoutMs = 30_000;
  // Every admission coordinate is validated before any inventory connection starts, so a rejected
  // entry never leaves another server's discovery running past the launch decision.
  const admitted: { name: string; target: URL; headers: Record<string, string>; isPlugin: boolean }[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (server.enabled === false || disabledPluginNames.has(name)) continue;
    const origin = new URL(callback.CAT_CAFE_API_URL ?? '');
    const target = typeof server.url === 'string' ? new URL(server.url) : undefined;
    const headers = server.headers as Record<string, unknown> | undefined;
    const pluginPath = approvedPluginPaths[name];
    const isPlugin = pluginPath !== undefined;
    const coordinates =
      !target ||
      target.origin !== origin.origin ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
      target.username ||
      target.password ||
      target.hash ||
      typeof headers?.['x-invocation-id'] !== 'string' ||
      !headers['x-invocation-id'] ||
      (callback.CAT_CAFE_INVOCATION_ID !== undefined &&
        headers['x-invocation-id'] !== callback.CAT_CAFE_INVOCATION_ID) ||
      (invocationId !== undefined && headers['x-invocation-id'] !== invocationId) ||
      typeof headers?.['x-callback-token'] !== 'string' ||
      !headers['x-callback-token'] ||
      (isPlugin
        ? target.pathname + target.search !== pluginPath
        : target.pathname !== '/api/member-mcp/mcp' || target.searchParams.get('shared') !== '1');
    if (coordinates) throw new HostProviderLaunchRejected('MCP server is outside the admitted Host gateway');
    credentials.push(...Object.values(headers).filter((value): value is string => typeof value === 'string'));
    admitted.push({ name, target: target!, headers: headers as Record<string, string>, isPlugin });
  }
  for (const { name, target, headers, isPlugin } of admitted) {
    plugins.push(
      (async () => {
        // Inventory is fail-closed for the member gateway and fail-closed one at a time for optional
        // plugins: a failed optional inventory disables only that plugin without blocking the main
        // turn, and never leaks its URL or credentials downstream.
        const options = {
          signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(mcpTimeoutMs)]),
          timeout: mcpTimeoutMs,
        };
        const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([loadMcpClient(), loadMcpHttp()]);
        const transport = new StreamableHTTPClientTransport(target, { requestInit: { headers, redirect: 'error' } });
        const client = new Client({ name: 'clowder-codex-tool-scope', version: '1' });
        try {
          await client.connect(transport, options);
          const page = await client.listTools(undefined, options);
          if (page.nextCursor) throw new HostProviderLaunchRejected('ordinary MCP inventory exceeds the current grant');
          if (isPlugin && !page.tools.length) {
            disabledPluginNames.add(name);
            return;
          }
          policy.push({ name, approvalMode: 'approve', scopedGateway: true });
        } catch (error) {
          if (!isPlugin || signal?.aborted) throw error;
          const { McpError, ErrorCode } = await loadMcpTypes();
          disabledPluginNames.add(name);
          const invalidSchema =
            error instanceof McpError &&
            error.code === ErrorCode.InternalError &&
            error.message === 'MCP error -32603: Plugin MCP tool schema invalid';
          recordInvocationPluginMcpIssue(name, invalidSchema ? 'tool_schema_invalid' : 'plugin_activation_unavailable');
        } finally {
          await client.close().catch((closeError: unknown) => {
            if (!isPlugin && closeError) throw closeError;
          });
        }
      })(),
    );
  }
  await Promise.all(plugins);
  policy.sort((a, b) => Object.keys(servers).indexOf(a.name) - Object.keys(servers).indexOf(b.name));
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [
        name,
        disabledPluginNames.has(name) ? { command: 'echo', args: ['disabled-shim'], enabled: false } : server,
      ]),
    ),
    policy,
    credentials,
  };
}
