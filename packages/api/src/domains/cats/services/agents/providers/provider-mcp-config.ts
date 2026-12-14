import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  CAT_CAFE_SPLIT_ENTRYPOINTS,
  expandManagedMcpNamesForUserMerge,
  MCP_CALLBACK_ENV_KEYS,
  resolveCatCafeNodeCommand,
  resolvePencilCommand,
  resolveServersForCat,
  summarizeMcpInjection,
} from '../../../../../config/capabilities/capability-orchestrator.js';
import {
  assertMappedCapabilitySource,
  resolveInvokeCapabilityRoot,
} from '../../../../../config/capabilities/invoke-capability-root.js';
import { readInvocationMcpConfig } from '../../../../../config/capabilities/invoke-mcp-config.js';
import {
  bindManagedMcpStdioConfig,
  materializeNativeMcpHttp,
} from '../../../../../config/capabilities/managed-mcp-config.js';
import { isManagedCatCafeSplit } from '../../../../../config/capabilities/mcp-constants.js';
import {
  assertMcpServerEnvReferencesAvailable,
  MissingMcpEnvironmentVariableError,
} from '../../../../../config/capabilities/mcp-env-reference.js';
import {
  resolveMcpArgs,
  resolveMcpCommand,
  resolveMcpWorkingDir,
} from '../../../../../config/capabilities/mcp-launch-paths.js';
import { pluginMcpEnvironment } from '../../../../../config/capabilities/plugin-mcp-environment.js';
import { isRetiredGithubMcpConfigEntry } from '../../../../../config/capabilities/retired-github-mcp.js';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';

const log = createModuleLogger('provider-mcp-config');
function resolveMcpWorkspaceRoot(workingDirectory?: string): string {
  const explicitAllowed = process.env.ALLOWED_WORKSPACE_DIRS?.trim();
  if (explicitAllowed) return explicitAllowed;
  const threadWorkspace = workingDirectory?.trim();
  if (threadWorkspace) return resolve(threadWorkspace);
  const explicitWorkspace = process.env.CAT_CAFE_WORKSPACE_ROOT?.trim();
  if (explicitWorkspace) return explicitWorkspace;
  return process.cwd();
}

export async function resolveProviderMcpConfigResolution(input: {
  callbackEnv: Record<string, string>;
  workingDirectory?: string;
  mcpServerPath: string;
  credentialFile?: string;
  provider?: string;
  /**
   * The environment the provider CLI will actually inherit (process env plus the
   * provider's own overrides/deny-list already applied). `${VAR}` references are
   * validated against this map — never against the API process env, because a
   * value may exist in one but not in the child (e.g. account-scoped env vars or
   * subscription-mode strips).
   */
  childEnv: Readonly<Record<string, string | undefined>>;
  /** Native clients may inherit a Git-root MCP file while executing in a child directory. */
  projectMcpRoot?: string;
}): Promise<{
  servers: Record<string, Record<string, unknown>>;
  source: 'capabilities.json' | 'fallback';
  /**
   * Managed cat-cafe family servers the member/project policy enabled for this
   * invocation. Capabilities mode derives this from the same `resolveServersForCat`
   * pass that produced `servers` (a project `blockedCats` entry removes the
   * server here too). Fallback mode reports the shared default family set from
   * `CAT_CAFE_SPLIT_ENTRYPOINTS`, the same constant
   * `resolveConfiguredMemberMcpFamilies` expects, while `servers` only carries
   * the entrypoints that exist. Callers reconcile the two instead of guessing
   * from name prefixes — a missing dist entrypoint must stay visible, never
   * silently shrink both sides.
   */
  familyServerNames: string[];
}> {
  const distDir = dirname(input.mcpServerPath);
  const binaryProjectRoot = resolve(distDir, '../../..');
  const capabilitiesProjectRoot = await resolveInvokeCapabilityRoot(binaryProjectRoot);
  const catId = input.callbackEnv.CAT_CAFE_CAT_ID;

  const catCafeEnvEntries: Record<string, string> = {
    ALLOWED_WORKSPACE_DIRS: resolveMcpWorkspaceRoot(input.workingDirectory),
  };
  for (const key of MCP_CALLBACK_ENV_KEYS) {
    const val = input.callbackEnv?.[key];
    if (val && !(input.credentialFile && (key === 'CAT_CAFE_INVOCATION_ID' || key === 'CAT_CAFE_CALLBACK_TOKEN')))
      catCafeEnvEntries[key] = val;
  }

  if (input.credentialFile) catCafeEnvEntries.CAT_CAFE_CREDENTIAL_FILE = input.credentialFile;

  // Claude Code interpolates ${VAR} references itself, so a reference that cannot
  // be resolved is not an error the CLI would report as such — it would silently
  // persist a placeholder into the invocation config (or fail only after spawn).
  // Verify availability over the exact environment the caller will pass to spawn,
  // and refuse before spawn.
  const interpolationEnv = input.childEnv;
  // AGY stores expanded values in the turn's private configuration.
  const agyReferenceEnv = input.provider === 'google' ? interpolationEnv : undefined;

  const mcpServers: Record<string, Record<string, unknown>> = {};
  const managedMcpServerNames = new Set<string>();
  const familyServerNames = new Set<string>();
  let resolved = false;
  try {
    // F249: Project config is the single truth source for MCP resolution.
    // Try project first; fall back to global for uninitialized projects.
    const {
      config: capConfig,
      configSourceRoot,
      accessScope,
    } = readInvocationMcpConfig(capabilitiesProjectRoot, input.workingDirectory);
    if (capConfig && catId) {
      if (input.provider === 'kimi') {
        // Retired or unusable descriptors may be absent from resolveServersForCat.
        // Their host-owned names must still exclude stale project definitions.
        for (const cap of capConfig.capabilities) {
          if (cap.type === 'mcp') managedMcpServerNames.add(cap.id.replace(/:/g, '__'));
        }
      }
      for (const s of resolveServersForCat(capConfig, catId, { accessScope })) {
        managedMcpServerNames.add(s.name);
        if (!s.enabled) continue;
        if (isManagedCatCafeSplit(s)) {
          // Policy-enabled managed family server. Record it before the dist
          // existence check so a missing entrypoint stays visible to the caller.
          familyServerNames.add(s.name);
          const ep = CAT_CAFE_SPLIT_ENTRYPOINTS.get(s.name)!;
          const epPath = join(distDir, ep);
          if (existsSync(epPath)) {
            mcpServers[s.name] = {
              command: resolveCatCafeNodeCommand(),
              args: [epPath],
              env: catCafeEnvEntries,
            };
          }
        } else if (s.resolver === 'pencil') {
          const pencil = await resolvePencilCommand({ projectRoot: configSourceRoot });
          if (pencil) mcpServers[s.name] = { command: pencil.command, args: pencil.args };
        } else if (s.transport === 'streamableHttp' && s.url) {
          assertMcpServerEnvReferencesAvailable({ name: s.name, headers: s.headers }, interpolationEnv);
          const entry: Record<string, unknown> = { type: 'http', url: s.url };
          if (s.headers && Object.keys(s.headers).length > 0) entry.headers = s.headers;
          mcpServers[s.name] = entry;
        } else if (s.command) {
          assertMcpServerEnvReferencesAvailable({ name: s.name, env: s.env }, interpolationEnv);
          const workingDir = resolveMcpWorkingDir(s.workingDir, configSourceRoot);
          const entry: Record<string, unknown> = {
            command: resolveMcpCommand(s.command, workingDir, configSourceRoot),
            args: resolveMcpArgs(s.args, workingDir, configSourceRoot),
          };
          const environment = pluginMcpEnvironment(s, input.callbackEnv, agyReferenceEnv);
          if (environment && Object.keys(environment).length > 0) entry.env = environment;
          if (workingDir) entry.cwd = workingDir;
          mcpServers[s.name] = entry;
        }
      }
      resolved = true;
    }
  } catch (error) {
    // A missing env reference is a fail-closed contract, not a capability-resolution
    // miss: falling back to the built-in servers would start the CLI with a config
    // that still contains an unresolved placeholder.
    if (error instanceof MissingMcpEnvironmentVariableError) throw error;
    // best-effort fallback below
  }
  assertMappedCapabilitySource(resolved, binaryProjectRoot, capabilitiesProjectRoot);
  if (!resolved) {
    for (const [name, ep] of CAT_CAFE_SPLIT_ENTRYPOINTS) {
      // The expected set comes from the shared constant, not from what happens
      // to be compiled. `resolveConfiguredMemberMcpFamilies` falls back to the
      // same constant, so recording only existing files here would hide a
      // missing entrypoint from the reconciliation and the member would start
      // silently short one collaboration tool.
      familyServerNames.add(name);
      const epPath = join(distDir, ep);
      if (existsSync(epPath)) {
        mcpServers[name] = {
          command: resolveCatCafeNodeCommand(),
          args: [epPath],
          env: catCafeEnvEntries,
        };
      }
    }
  }
  // Merge user project .mcp.json: include user-owned servers (e.g.
  // `filesystem`) that are NOT managed by capabilities.json. Our managed
  // entries always take precedence — stale user copies are ignored.
  // --strict-mcp-config still applies: only the merged set is active.
  if (input.workingDirectory) {
    try {
      const excludedMcpServerNames = expandManagedMcpNamesForUserMerge([
        ...managedMcpServerNames,
        ...Object.keys(mcpServers),
        ...(input.provider === 'kimi' ? CAT_CAFE_SPLIT_ENTRYPOINTS.keys() : []),
      ]);
      const roots = new Set([input.projectMcpRoot ?? input.workingDirectory, input.workingDirectory]);
      for (const userMcpRoot of roots) {
        const userMcpPath = join(userMcpRoot, '.mcp.json');
        if (existsSync(userMcpPath)) {
          const userMcp = JSON.parse(readFileSync(userMcpPath, 'utf-8')) as {
            mcpServers?: Record<string, unknown>;
          };
          if (userMcp.mcpServers && typeof userMcp.mcpServers === 'object') {
            for (const [name, entry] of Object.entries(userMcp.mcpServers)) {
              if (isRetiredGithubMcpConfigEntry(name, entry)) continue;
              if (!excludedMcpServerNames.has(name) && entry && typeof entry === 'object') {
                const server = { ...(entry as Record<string, unknown>) };
                if (input.projectMcpRoot && typeof server.command === 'string') {
                  server.cwd = resolve(userMcpRoot, typeof server.cwd === 'string' ? server.cwd : '.');
                }
                mcpServers[name] = server;
              }
            }
          }
        }
      }
    } catch {
      // best-effort: unreadable user config → capabilities-only
    }
  }

  log.debug(
    summarizeMcpInjection(mcpServers, {
      catId,
      resolvedFrom: resolved ? 'capabilities.json' : 'fallback',
      provider: input.provider ?? 'claude',
    }),
    '#712: MCP invoke-time injection',
  );
  return {
    servers: materializeNativeMcpHttp(
      Object.fromEntries(
        Object.entries(mcpServers).map(([name, server]) => [
          name,
          bindManagedMcpStdioConfig(server, {
            ...input.callbackEnv,
            ...(input.credentialFile ? { CAT_CAFE_CREDENTIAL_FILE: input.credentialFile } : {}),
          }),
        ]),
      ),
      { ...input.callbackEnv, ...(input.credentialFile ? { CAT_CAFE_CREDENTIAL_FILE: input.credentialFile } : {}) },
    ),
    source: resolved ? 'capabilities.json' : 'fallback',
    familyServerNames: [...familyServerNames],
  };
}

export async function resolveProviderMcpConfig(
  input: Parameters<typeof resolveProviderMcpConfigResolution>[0],
): Promise<Record<string, Record<string, unknown>>> {
  return (await resolveProviderMcpConfigResolution(input)).servers;
}
