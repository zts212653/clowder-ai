import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SHARED_BROWSER_RESOLVER } from '../../../domains/browser/shared-browser-descriptor.js';
import { createModuleLogger } from '../../../infrastructure/logger.js';
import {
  CAT_CAFE_SPLIT_ENTRYPOINTS,
  expandManagedMcpNamesForUserMerge,
  MCP_CALLBACK_ENV_KEYS,
  summarizeMcpInjection,
} from '../capability-orchestrator.js';
import { observeInvocationMcpSource, readInvocationMcpFile } from '../invoke-mcp-config.js';
import { bindManagedMcpStdioConfig, materializeNativeMcpHttp } from '../managed-mcp-config.js';
import { isRetiredHostMcpDescriptor, MCP_SESSION_ENV_KEYS } from '../mcp-constants.js';
import { captureMcpEnvironment } from '../mcp-environment-capture.js';
import { bindPluginMcpEnvironment } from '../plugin-mcp-environment.js';
import { isRetiredGithubMcpConfigEntry } from '../retired-github-mcp.js';
import { resolveMemberMcp } from './resolved-member-mcp.js';

const log = createModuleLogger('provider-mcp-config');
const clearedHostAuthority = Object.fromEntries(
  [
    ...MCP_CALLBACK_ENV_KEYS,
    ...MCP_SESSION_ENV_KEYS,
    'CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE',
    'CAT_CAFE_NATIVE_CONNECTION_ID',
    'CAT_CAFE_DATA_DIR',
    'ALLOWED_WORKSPACE_DIRS',
  ].map((key) => [key, '']),
);

export interface ProviderMcpConfigPlan {
  readonly workspace?: {
    readonly enabled: boolean;
    readonly nativeDirectory: string;
    readonly projectRoot: string;
    readonly layers: readonly { path: string; cwd: string }[];
  };
  readonly servers: Record<string, Record<string, unknown>>;
  readonly suppressed?: Record<string, { url?: string }>;
  readonly source: 'capabilities.json' | 'fallback';
  readonly pluginMcpServerNames: readonly string[];
  readonly pluginSourceServerNames?: readonly string[];
  readonly catCafeMcpServerNames: readonly string[];
}

function catCafeEnvironment(
  input: { callbackEnv: Record<string, string>; credentialFile?: string },
  previous: Record<string, string>,
) {
  const env = { ...previous };
  if (input.credentialFile) {
    delete env.CAT_CAFE_INVOCATION_ID;
    delete env.CAT_CAFE_CALLBACK_TOKEN;
  }
  for (const key of MCP_CALLBACK_ENV_KEYS) {
    const value = input.callbackEnv[key];
    if (value && !(input.credentialFile && (key === 'CAT_CAFE_INVOCATION_ID' || key === 'CAT_CAFE_CALLBACK_TOKEN')))
      env[key] = value;
  }
  if (input.credentialFile) env.CAT_CAFE_CREDENTIAL_FILE = input.credentialFile;
  return env;
}

export async function captureProviderMcpConfig(input: {
  callbackEnv: Record<string, string>;
  workingDirectory?: string;
  mcpServerPath: string;
  credentialFile?: string;
  provider?: string;
  /** When installing a declared workspace file, preserve capability tombstones across both file layers. */
  reserveConfiguredNames?: boolean;
  /** Native clients may inherit a Git-root MCP file while executing in a child directory. */
  projectMcpRoot?: string;
}): Promise<ProviderMcpConfigPlan> {
  const distDir = dirname(input.mcpServerPath);
  const binaryProjectRoot = resolve(distDir, '../../..');
  const catId = input.callbackEnv.CAT_CAFE_CAT_ID;

  const { servers, resolved, allowedWorkspaceDirs, configuredNames, managedNames } = await resolveMemberMcp({
    binaryRoot: binaryProjectRoot,
    catId,
    workingDirectory: input.workingDirectory,
  });
  const catCafeEnvEntries = catCafeEnvironment(input, { ALLOWED_WORKSPACE_DIRS: allowedWorkspaceDirs });
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const suppressed: Record<string, { url?: string }> = {};
  const pluginMcpServerNames: string[] = [];
  const pluginSourceServerNames: string[] = [];
  const catCafeMcpServerNames: string[] = [];
  for (const server of servers) {
    if (!server.enabled) {
      if (!server.unavailable)
        suppressed[server.name] = server.transport === 'streamableHttp' && server.url ? { url: server.url } : {};
      continue;
    }
    if (server.source === 'plugin') pluginSourceServerNames.push(server.name);
    if (server.transport === 'streamableHttp' && server.url) {
      mcpServers[server.name] = { type: 'http', url: server.url, ...(server.headers && { headers: server.headers }) };
      continue;
    }
    if (server.catCafe) catCafeMcpServerNames.push(server.name);
    if (server.plugin) pluginMcpServerNames.push(server.name);
    const env = server.catCafe
      ? catCafeEnvEntries
      : server.plugin
        ? bindPluginMcpEnvironment(server.env ?? {}, input.callbackEnv)
        : server.env;
    mcpServers[server.name] = {
      command: server.command,
      args: server.args,
      ...(env && Object.keys(env).length && { env }),
      ...(server.workingDir &&
        !server.catCafe &&
        server.resolver !== 'pencil' &&
        server.resolver !== SHARED_BROWSER_RESOLVER && { cwd: server.workingDir }),
    };
  }
  // Merge user project .mcp.json: include user-owned servers (e.g.
  // `filesystem`) that are NOT managed by capabilities.json. Our managed
  // entries always take precedence — stale user copies are ignored.
  // --strict-mcp-config still applies: only the merged set is active.
  if (input.workingDirectory) {
    try {
      const excludedMcpServerNames = expandManagedMcpNamesForUserMerge([
        ...managedNames,
        ...(input.reserveConfiguredNames ? [...configuredNames, ...CAT_CAFE_SPLIT_ENTRYPOINTS.keys()] : []),
        ...Object.keys(mcpServers),
      ]);
      const roots = new Set([input.projectMcpRoot ?? input.workingDirectory, input.workingDirectory]);
      for (const userMcpRoot of roots) {
        const userMcpPath = join(userMcpRoot, '.mcp.json');
        if (existsSync(userMcpPath)) {
          const userMcp = JSON.parse(readInvocationMcpFile(userMcpPath)) as {
            mcpServers?: Record<string, unknown>;
          };
          if (userMcp.mcpServers && typeof userMcp.mcpServers === 'object') {
            for (const [name, entry] of Object.entries(userMcp.mcpServers)) {
              if (isRetiredGithubMcpConfigEntry(name, entry)) continue;
              if (!excludedMcpServerNames.has(name) && entry && typeof entry === 'object') {
                const server = captureMcpEnvironment(entry as Record<string, unknown>);
                if (isRetiredHostMcpDescriptor(name, server, binaryProjectRoot)) continue;
                if (input.projectMcpRoot && typeof server.command === 'string') {
                  server.cwd = resolve(userMcpRoot, typeof server.cwd === 'string' ? server.cwd : '.');
                }
                mcpServers[name] = server;
              }
            }
          }
        } else observeInvocationMcpSource(userMcpPath, null);
      }
    } catch {
      // best-effort: unreadable user config → capabilities-only
    }
  }

  log.debug(
    summarizeMcpInjection(mcpServers, {
      catId,
      resolvedFrom: resolved ? 'capabilities.json' : 'fallback',
      provider: input.provider ?? 'native',
    }),
    '#712: MCP invoke-time injection',
  );
  return structuredClone({
    servers: mcpServers,
    ...(Object.keys(suppressed).length && { suppressed }),
    source: resolved ? 'capabilities.json' : 'fallback',
    pluginMcpServerNames,
    pluginSourceServerNames,
    catCafeMcpServerNames,
  });
}

export async function materializeProviderMcpConfig(
  plan: ProviderMcpConfigPlan,
  input: { callbackEnv: Record<string, string>; credentialFile?: string },
) {
  const callback = {
    ...input.callbackEnv,
    ...(input.credentialFile ? { CAT_CAFE_CREDENTIAL_FILE: input.credentialFile } : {}),
  };
  return {
    servers: await materializeNativeMcpHttp(
      Object.fromEntries(
        Object.entries(plan.servers).map(([name, server]) => {
          const declaredEnvironment = server.env as Record<string, string> | undefined;
          const configured = plan.pluginMcpServerNames.includes(name)
            ? { ...server, env: bindPluginMcpEnvironment(declaredEnvironment ?? {}, callback) }
            : plan.catCafeMcpServerNames.includes(name)
              ? { ...server, env: catCafeEnvironment(input, declaredEnvironment ?? {}) }
              : typeof server.command === 'string'
                ? { ...server, env: { ...declaredEnvironment, ...clearedHostAuthority } }
                : server;
          return [
            name,
            input.callbackEnv.CAT_CAFE_MCP_TRANSPORT === 'shared'
              ? configured
              : bindManagedMcpStdioConfig(configured, callback),
          ];
        }),
      ),
      callback,
    ),
    source: plan.source,
    pluginSourceServerNames: plan.pluginSourceServerNames ?? plan.pluginMcpServerNames,
  };
}
