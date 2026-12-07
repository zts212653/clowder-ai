/**
 * #712: Shared MCP constants — single source of truth for split entrypoints
 * and callback env keys used across all provider inject-time paths.
 */

import { isAbsolute, resolve } from 'node:path';
import {
  CAT_CAFE_SPLIT_ENTRYPOINTS,
  RETIRED_HOST_MCP_SPLIT_ID,
} from '@cat-cafe/mcp-server/dist/mcp-launch-contract.js';
import type { CapabilityEntry } from '@cat-cafe/shared';
import { resolveRuntimeAssetRoot } from '../../utils/monorepo-root.js';
import { pathsEqual } from '../../utils/project-path.js';

export {
  CAT_CAFE_SPLIT_ENTRYPOINTS,
  MCP_CALLBACK_ENV_KEYS,
  MCP_SESSION_ENV_KEYS,
  RETIRED_HOST_MCP_SPLIT_ID,
} from '@cat-cafe/mcp-server/dist/mcp-launch-contract.js';

/** Include F193 same-repo external migration entries in runtime binary/env binding. */
export function isManagedCatCafeSplit(server: { name: string; source: string; args?: readonly string[] }): boolean {
  const entrypoint = CAT_CAFE_SPLIT_ENTRYPOINTS.get(server.name);
  if (!entrypoint) return false;
  if (server.source === 'cat-cafe') return true;
  return (
    server.source === 'external' &&
    typeof server.args?.[0] === 'string' &&
    server.args[0].replace(/\\/g, '/').endsWith(`packages/mcp-server/dist/${entrypoint}`)
  );
}

export function isRetiredManagedCatCafeSplit(capability: CapabilityEntry): boolean {
  if (
    capability.type !== 'mcp' ||
    capability.source !== 'cat-cafe' ||
    capability.pluginId ||
    capability.mcpServerOverride ||
    capability.mcpServer?.args?.length !== 1 ||
    capability.id !== RETIRED_HOST_MCP_SPLIT_ID
  )
    return false;

  const entrypoint = capability.mcpServer.args[0];
  const filename = capability.id.slice('cat-cafe-'.length);
  return (
    typeof entrypoint === 'string' &&
    entrypoint.replace(/\\/g, '/').endsWith(`/packages/mcp-server/dist/${filename}.js`)
  );
}

/** Suppress only legacy external descriptors that point to this Host's retired entrypoint. */
export function isRetiredHostMcpDescriptor(
  name: string,
  server: { command?: unknown; args?: unknown },
  binaryRoot?: string,
): boolean {
  if (
    name !== RETIRED_HOST_MCP_SPLIT_ID ||
    (server.command !== 'node' && server.command !== resolveCatCafeNodeCommand()) ||
    !Array.isArray(server.args) ||
    server.args.length !== 1
  )
    return false;
  const [entrypoint] = server.args;
  if (typeof entrypoint !== 'string' || !isAbsolute(entrypoint)) return false;
  const filename = name.slice('cat-cafe-'.length);
  return pathsEqual(
    resolve(entrypoint),
    resolve(binaryRoot ?? resolveRuntimeAssetRoot(), 'packages/mcp-server/dist', filename + '.js'),
  );
}

/** Use the Node executable that is already running Clowder AI for managed MCP servers. */
export function resolveCatCafeNodeCommand(): string {
  return process.execPath?.trim() || 'node';
}

const LEGACY_CAT_CAFE_MCP_ID = 'cat-cafe';

/** Expand managed MCP names so old monolith aliases cannot re-enter user merges. */
export function expandManagedMcpNamesForUserMerge(names: Iterable<string>): Set<string> {
  const expanded = new Set(names);
  let hasCatCafeFamily = expanded.has(LEGACY_CAT_CAFE_MCP_ID);
  for (const splitId of CAT_CAFE_SPLIT_ENTRYPOINTS.keys()) {
    if (expanded.has(splitId)) {
      hasCatCafeFamily = true;
      break;
    }
  }
  if (hasCatCafeFamily) {
    expanded.add(LEGACY_CAT_CAFE_MCP_ID);
    for (const splitId of CAT_CAFE_SPLIT_ENTRYPOINTS.keys()) expanded.add(splitId);
  }
  return expanded;
}

/** Patterns that indicate an env key value should be redacted in debug output. */
export const SENSITIVE_KEY_PATTERNS = [
  'KEY',
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'CREDENTIAL',
  'AUTH',
  'BEARER',
  'COOKIE',
  'SESSION',
];

/** Build a debug-safe summary of MCP servers for structured logging. */
export function summarizeMcpInjection(
  mcpServers: Record<string, Record<string, unknown>>,
  opts?: { catId?: string; resolvedFrom?: string; provider?: string },
): Record<string, unknown> {
  return {
    provider: opts?.provider ?? 'unknown',
    ...(opts?.catId ? { catId: opts.catId } : {}),
    ...(opts?.resolvedFrom ? { resolvedFrom: opts.resolvedFrom } : {}),
    serverCount: Object.keys(mcpServers).length,
    servers: Object.entries(mcpServers).map(([name, cfg]) => ({
      name,
      type: cfg.type ?? 'stdio',
      command: cfg.command,
    })),
  };
}
