import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Resolve default MCP server path for monorepo layouts.
 * Supports API started from:
 * - repo root (cwd=.../cat-cafe)
 * - packages/api (cwd=.../cat-cafe/packages/api)
 * - API dist/src subdirs in some tooling (best-effort fallback)
 */
export function resolveDefaultMcpServerPath(cwd = process.cwd()): string | undefined {
  const candidates = [
    resolve(cwd, '../mcp-server/dist/index.js'),
    resolve(cwd, 'packages/mcp-server/dist/index.js'),
    resolve(cwd, '../../packages/mcp-server/dist/index.js'),
  ];

  // Desktop declares its shipped binaries separately from the writable project.
  const installedRoot = process.env.CAT_CAFE_RUNTIME_ROOT?.trim();
  if (installedRoot) candidates.push(resolve(installedRoot, 'packages/mcp-server/dist/index.js'));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
