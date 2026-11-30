import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AGY_NATIVE_READ_TOOLS, AGY_NATIVE_TOOLS } from './agy-native-tools.js';

export type AgyNativePermissionMode = 'request-review' | 'always-proceed';

/** Translate the operator permission choice; task custody and callback authority remain canonical. */
export function buildAgyNativePolicy(input: {
  workspaceRoot: string;
  autoApprove?: boolean;
  readOnly?: boolean;
  pluginServerName?: string;
  allowWorkspaceWrites?: boolean;
  interactiveApproval?: boolean;
}) {
  const root = realpathSync(input.workspaceRoot);
  if (!lstatSync(root).isDirectory()) throw new Error('AGY workspace root must be a directory');
  const member = input.pluginServerName !== undefined;
  const autoApprove = input.autoApprove === true && !input.readOnly && !member;
  const permissionMode: AgyNativePermissionMode = autoApprove ? 'always-proceed' : 'request-review';
  const reviewAllowsWrite =
    !autoApprove && !input.readOnly && !member && Boolean(input.allowWorkspaceWrites || input.interactiveApproval);
  const reviewAllowsCommand = !autoApprove && !input.readOnly && !member && Boolean(input.interactiveApproval);
  return {
    workspaceRoot: root,
    permissionMode,
    agentTools: member ? [] : input.readOnly ? AGY_NATIVE_READ_TOOLS : AGY_NATIVE_TOOLS,
    cliArgs: autoApprove ? ['--dangerously-skip-permissions'] : ['--sandbox'],
    settings: {
      enableTerminalSandbox: !autoApprove,
      toolPermission: permissionMode,
      allowNonWorkspaceAccess: autoApprove,
      permissions: {
        allow: input.readOnly
          ? []
          : [
              ...(autoApprove ? ['write_file(*)', 'command(*)', 'unsandboxed(*)'] : []),
              ...(reviewAllowsWrite ? ['write_file(*)'] : []),
              ...(reviewAllowsCommand ? ['command(*)'] : []),
              'mcp(*)',
            ],
        deny: input.readOnly
          ? ['command(*)', 'unsandboxed(*)', 'write_file(*)', 'mcp(*)']
          : member
            ? ['command(*)', 'unsandboxed(*)', 'write_file(*)']
            : [],
      },
    },
  };
}

export type AgyNativeWorkspacePreflight =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'workspace_executable_customization';
      readonly path: string;
    };

function withinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function resolvePhysicalInsideRoot(root: string, relEntry: string): boolean {
  if (!relEntry || isAbsolute(relEntry)) return false;
  const logical = resolve(root, relEntry);
  if (!withinRoot(root, logical)) return false;
  let parent = logical;
  const suffix: string[] = [];
  while (!existsSync(parent) && dirname(parent) !== parent) {
    suffix.unshift(basename(parent));
    parent = dirname(parent);
  }
  try {
    if (lstatSync(parent).isSymbolicLink()) {
      const target = realpathSync(parent);
      if (!withinRoot(root, target)) return false;
    }
    const physical = join(realpathSync(parent), ...suffix);
    return withinRoot(root, physical);
  } catch {
    return false;
  }
}

function isSafeWorkspaceSkillsJson(root: string, filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 256 * 1024) return false;
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return true;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (key !== 'entries' && key !== 'inherits') return false;
      const list = obj[key];
      if (list === undefined) continue;
      if (!Array.isArray(list)) return false;
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        const entryPath = (item as Record<string, unknown>).path;
        if (typeof entryPath !== 'string' || !resolvePhysicalInsideRoot(root, entryPath)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function appendNestedPluginManifestPaths(
  pluginDir: string,
  children: readonly string[],
  nestedDirName: string,
  paths: string[],
): boolean {
  for (const matchDir of children.filter((c) => c.toLowerCase() === nestedDirName)) {
    const dirPath = join(pluginDir, matchDir);
    const dirStat = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    for (const nestedManifest of readdirSync(dirPath).filter((c) => c.toLowerCase() === 'plugin.json')) {
      paths.push(join(dirPath, nestedManifest));
    }
  }
  return true;
}

function collectOrderedPluginManifestPaths(pluginDir: string, children: readonly string[]): string[] | null {
  const paths: string[] = [];
  for (const nestedDirName of ['.antigravity-plugin', '.gemini-plugin']) {
    if (!appendNestedPluginManifestPaths(pluginDir, children, nestedDirName, paths)) return null;
  }
  for (const rootManifest of children.filter((c) => c.toLowerCase() === 'plugin.json')) {
    paths.push(join(pluginDir, rootManifest));
  }
  return paths;
}

function readPluginManifestDisabled(pluginDir: string, children: readonly string[]): boolean | 'conflict' | null {
  const candidatePaths = collectOrderedPluginManifestPaths(pluginDir, children);
  if (!candidatePaths) return null;
  const disabledFlags: boolean[] = [];
  for (const manifestPath of candidatePaths) {
    const mStat = lstatSync(manifestPath, { throwIfNoEntry: false });
    if (!mStat || mStat.isSymbolicLink() || !mStat.isFile() || mStat.size > 256 * 1024) return null;
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    disabledFlags.push((parsed as Record<string, unknown>).disabled === true);
  }
  if (disabledFlags.length === 0) return false;
  if (disabledFlags.some(Boolean) !== disabledFlags.every(Boolean)) return 'conflict';
  return disabledFlags[0] === true;
}

function isSafeWorkspacePluginDir(pluginDir: string, allowExecutable: boolean): boolean {
  try {
    const stat = lstatSync(pluginDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const children = readdirSync(pluginDir);
    const manifestState = readPluginManifestDisabled(pluginDir, children);
    if (manifestState === null) return false;
    const disabled = manifestState === true;
    for (const child of children) {
      const cPath = join(pluginDir, child);
      if (lstatSync(cPath).isSymbolicLink()) return false;
      const cLower = child.toLowerCase();
      if (
        (cLower === 'hooks.json' || cLower === 'mcp_config.json' || cLower === 'bin') &&
        !disabled &&
        !allowExecutable
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Workspace hooks/MCP/agents execute or rewrite model/tool behavior before host policy can act. */
export function preflightAgyNativeWorkspace(
  workspaceRoot: string,
  options?: { readonly hostAgentName?: string; readonly allowWorkspaceExecutableConfig?: boolean },
): AgyNativeWorkspacePreflight {
  const root = realpathSync(workspaceRoot);
  const entries = readdirSync(root);
  const hostAgentLower = options?.hostAgentName?.toLowerCase();
  const allowExecutable = options?.allowWorkspaceExecutableConfig === true;
  for (const entry of entries.filter((name) => name.toLowerCase() === '.agents')) {
    const agentsDir = join(root, entry);
    const dirStat = lstatSync(agentsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, reason: 'workspace_executable_customization', path: agentsDir };
    }
    for (const child of readdirSync(agentsDir)) {
      const childPath = join(agentsDir, child);
      const lower = child.toLowerCase();
      let childStat: ReturnType<typeof lstatSync>;
      try {
        childStat = lstatSync(childPath);
      } catch {
        return { ok: false, reason: 'workspace_executable_customization', path: childPath };
      }
      if (
        ['hooks.json', 'mcp_config.json', 'plugins.json', 'agents', 'plugins', 'skills.json'].includes(lower) &&
        childStat.isSymbolicLink()
      ) {
        return { ok: false, reason: 'workspace_executable_customization', path: childPath };
      }
      if (lower === 'hooks.json' || lower === 'mcp_config.json' || lower === 'plugins.json') {
        if (!childStat.isFile() || !allowExecutable) {
          return { ok: false, reason: 'workspace_executable_customization', path: childPath };
        }
        continue;
      }
      if (lower === 'agents') {
        if (!childStat.isDirectory()) {
          return { ok: false, reason: 'workspace_executable_customization', path: childPath };
        }
        const subAgents = readdirSync(childPath);
        if (subAgents.length === 0) continue;
        if (!hostAgentLower) {
          return { ok: false, reason: 'workspace_executable_customization', path: childPath };
        }
        for (const sub of subAgents) {
          const subPath = join(childPath, sub);
          if (lstatSync(subPath).isSymbolicLink() || sub.toLowerCase() === hostAgentLower) {
            return { ok: false, reason: 'workspace_executable_customization', path: subPath };
          }
        }
        continue;
      }
      if (lower === 'skills.json') {
        if (!isSafeWorkspaceSkillsJson(root, childPath)) {
          return { ok: false, reason: 'workspace_executable_customization', path: childPath };
        }
        continue;
      }
      if (lower === 'plugins') {
        if (!childStat.isDirectory()) {
          return { ok: false, reason: 'workspace_executable_customization', path: childPath };
        }
        for (const pluginName of readdirSync(childPath)) {
          const pluginPath = join(childPath, pluginName);
          if (!isSafeWorkspacePluginDir(pluginPath, allowExecutable)) {
            return { ok: false, reason: 'workspace_executable_customization', path: pluginPath };
          }
        }
      }
    }
  }
  return { ok: true };
}

function isNonEmptyWorkspaceSkillsJson(filePath: string): boolean {
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    const inherits = Array.isArray(parsed.inherits) ? parsed.inherits : [];
    return entries.length > 0 || inherits.length > 0;
  } catch {
    return false;
  }
}

function isDisabledPluginDir(pluginDir: string): boolean {
  try {
    return readPluginManifestDisabled(pluginDir, readdirSync(pluginDir)) === true;
  } catch {
    return false;
  }
}

/**
 * Collect canonical admitted workspace `.agents/` customizations (outside ordinary
 * `.agents/skills/`, which are materialized into the isolated profile separately).
 * When any admitted customization is present (opt-in hooks/MCP/plugins.json, active safe
 * skill-only `.agents/plugins/*`, non-empty `.agents/agents/*`, or non-empty `.agents/skills.json`),
 * launch retains the named `--agent` + `--add-dir` path so AGY CLI loads those customizations.
 */
export function discoverAdmittedWorkspaceCustomizations(
  workspaceRoot: string,
  options?: { readonly allowWorkspaceExecutableConfig?: boolean },
): {
  readonly hookFiles: string[];
  readonly pluginEntries: string[];
  readonly customizationEntries: string[];
} {
  const root = realpathSync(workspaceRoot);
  const allowExecutable = options?.allowWorkspaceExecutableConfig === true;
  const hookFiles: string[] = [];
  const pluginEntries: string[] = [];
  const customizationEntries: string[] = [];
  for (const entry of readdirSync(root).sort()) {
    if (entry.toLowerCase() !== '.agents') continue;
    const agentsDir = join(root, entry);
    const dirStat = lstatSync(agentsDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    for (const child of readdirSync(agentsDir).sort()) {
      const childPath = join(agentsDir, child);
      const lower = child.toLowerCase();
      const childStat = lstatSync(childPath, { throwIfNoEntry: false });
      if (!childStat || childStat.isSymbolicLink()) continue;
      if (lower === 'hooks.json' && allowExecutable && childStat.isFile()) {
        const resolved = realpathSync(childPath);
        if (withinRoot(root, resolved)) {
          hookFiles.push(resolved);
          customizationEntries.push(resolved);
        }
      } else if ((lower === 'mcp_config.json' || lower === 'plugins.json') && allowExecutable && childStat.isFile()) {
        const resolved = realpathSync(childPath);
        if (withinRoot(root, resolved)) {
          if (lower === 'plugins.json') pluginEntries.push(resolved);
          customizationEntries.push(resolved);
        }
      } else if (lower === 'plugins' && childStat.isDirectory()) {
        for (const pluginName of readdirSync(childPath).sort()) {
          const pluginPath = join(childPath, pluginName);
          if (!isSafeWorkspacePluginDir(pluginPath, allowExecutable) || isDisabledPluginDir(pluginPath)) continue;
          const resolved = realpathSync(pluginPath);
          if (withinRoot(root, resolved)) {
            pluginEntries.push(resolved);
            customizationEntries.push(resolved);
          }
        }
      } else if (lower === 'agents' && childStat.isDirectory()) {
        for (const sub of readdirSync(childPath).sort()) {
          const subPath = join(childPath, sub);
          const subStat = lstatSync(subPath, { throwIfNoEntry: false });
          if (!subStat || subStat.isSymbolicLink()) continue;
          const resolved = realpathSync(subPath);
          if (withinRoot(root, resolved)) customizationEntries.push(resolved);
        }
      } else if (
        lower === 'skills.json' &&
        childStat.isFile() &&
        isSafeWorkspaceSkillsJson(root, childPath) &&
        isNonEmptyWorkspaceSkillsJson(childPath)
      ) {
        const resolved = realpathSync(childPath);
        if (withinRoot(root, resolved)) customizationEntries.push(resolved);
      }
    }
  }
  return { hookFiles, pluginEntries, customizationEntries };
}
