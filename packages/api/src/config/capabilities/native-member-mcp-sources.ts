import type { McpServerDescriptor } from '@cat-cafe/shared';
import { bindManagedMcpStdioConfig } from './managed-mcp-config.js';
import { MCP_CALLBACK_ENV_KEYS, MCP_SESSION_ENV_KEYS } from './mcp-constants.js';
import { bindPluginMcpEnvironment } from './plugin-mcp-environment.js';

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
