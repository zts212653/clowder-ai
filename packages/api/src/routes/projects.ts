/**
 * Project Directory Browser Routes
 * GET /api/projects/browse        - 浏览目录结构
 * GET /api/projects/cwd           - 获取服务器工作目录
 * POST /api/projects/pick-directory - 打开系统原生文件选择器
 */

import { execFile } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, posix, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  classifyProjectSelection,
  resolvePersistentProjectPath,
  validateNewProjectPath,
} from '../utils/persistent-project-path.js';
import { getAllowedRoots, isDenylistMode, isUnderAllowedRoot, validateProjectPath } from '../utils/project-path.js';
import { resolveHeaderUserId } from '../utils/request-identity.js';
import { addLocalOwnerGate } from './local-owner-gate.js';
import { resolveRecommendedProjectPath } from './project-workspace-recommendation.js';

const execFileAsync = promisify(execFile);

const WINDOWS_PICK_DIRECTORY_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
  '$dialog.ShowNewFolderButton = $false',
  '$dialog.Description = "Select project directory"',
  'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
  '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '  Write-Output $dialog.SelectedPath',
  '}',
].join('; ');

export type PickDirectoryResult =
  | { status: 'picked'; path: string }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

export interface NativeDirectoryPickerCommand {
  command: string;
  args: string[];
}

export function normalizePickedDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]}:\\`;
  }
  return trimmed.replace(/[\\/]$/, '');
}

export function getPickDirectoryCommand(platformName = process.platform): NativeDirectoryPickerCommand | null {
  switch (platformName) {
    case 'darwin':
      return { command: 'osascript', args: ['-e', 'POSIX path of (choose folder)'] };
    case 'win32':
      return {
        command: 'powershell.exe',
        args: ['-NoProfile', '-STA', '-Command', WINDOWS_PICK_DIRECTORY_SCRIPT],
      };
    default:
      return null;
  }
}

function getPathApi(platformName = process.platform) {
  return platformName === 'win32' ? win32 : posix;
}

export function splitProjectCompletePrefix(
  prefix: string,
  cwd: string,
  platformName = process.platform,
): { parentDir: string; fragment: string } {
  const pathApi = getPathApi(platformName);
  const expandedPrefix =
    prefix.startsWith('~/') || (platformName === 'win32' && prefix.startsWith('~\\'))
      ? homedir() + prefix.slice(1)
      : prefix;
  const absPrefix = pathApi.resolve(cwd, expandedPrefix);
  const hasTrailingSeparator = platformName === 'win32' ? /[\\/]$/.test(prefix) : prefix.endsWith('/');
  return {
    parentDir: hasTrailingSeparator ? absPrefix : pathApi.dirname(absPrefix),
    fragment: hasTrailingSeparator ? '' : pathApi.basename(absPrefix),
  };
}

export function getProjectBrowseParent(validatedPath: string, platformName = process.platform): string | null {
  const pathApi = getPathApi(platformName);
  const parent = pathApi.dirname(validatedPath);
  return parent === validatedPath ? null : parent;
}

export interface DriveInfo {
  letter: string;
  path: string;
  label: string;
}

/**
 * Enumerate available Windows drive letters by probing each letter's root.
 * Returns [] on non-Windows platforms (single root filesystem).
 * Skips A:/B: (legacy floppy reservations) and inaccessible drives.
 */
export async function listAvailableDrives(
  platformName = process.platform,
  probeRealpath: (root: string) => Promise<string> | string = realpath,
): Promise<DriveInfo[]> {
  if (platformName !== 'win32') return [];
  // C-Z: skip A/B (floppy legacy), probe the rest.
  const probes: Promise<DriveInfo | null>[] = [];
  for (let code = 'C'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    probes.push(
      (async () => {
        try {
          const resolvedPath = await probeRealpath(root);
          return { letter, path: resolvedPath, label: `本地磁盘 (${letter}:)` };
        } catch {
          // Drive not mounted / inaccessible - skip silently.
          return null;
        }
      })(),
    );
  }
  const results = await Promise.all(probes);
  return results.filter((drive): drive is DriveInfo => drive !== null);
}

/**
 * Shell out to the host OS native folder picker.
 * Returns a discriminated result: picked / cancelled / error.
 */
export async function execPickDirectory(): Promise<PickDirectoryResult> {
  const picker = getPickDirectoryCommand();
  if (!picker) {
    return {
      status: 'error',
      message: `Native directory picker is not supported on ${process.platform}. Enter the project path manually.`,
    };
  }

  try {
    const { stdout } = await execFileAsync(picker.command, picker.args, { timeout: 120_000 });
    const picked = normalizePickedDirectoryPath(stdout);
    if (!picked) return { status: 'cancelled' };
    const pickedStat = await stat(picked);
    if (!pickedStat.isDirectory()) return { status: 'error', message: 'Selected path is not a directory' };
    return { status: 'picked', path: picked };
  } catch (err: unknown) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '');
    if (stderr.includes('User canceled')) return { status: 'cancelled' };
    return { status: 'error', message: stderr || (err instanceof Error ? err.message : 'Unknown error') };
  }
}

/** Swappable reference for testing — route calls this instead of execPickDirectory directly */
export let _pickDirectoryImpl: () => Promise<PickDirectoryResult> = execPickDirectory;
export function setPickDirectoryImpl(fn: () => Promise<PickDirectoryResult>): void {
  _pickDirectoryImpl = fn;
}

export interface ProjectEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

function requireTrustedProjectIdentity(request: FastifyRequest, reply: FastifyReply): string | null {
  const userId = resolveHeaderUserId(request);
  if (!userId) {
    reply.status(401);
    return null;
  }
  return userId;
}

export const projectsRoutes: FastifyPluginAsync = async (app) => {
  addLocalOwnerGate(app, 'Identity required (X-Cat-Cafe-User header)');
  // Retain the legacy endpoint name, but recommend workspace truth rather than API process.cwd().
  app.get('/api/projects/cwd', async (_request, reply) => {
    const path = await resolveRecommendedProjectPath(reply);
    if (path) return { path, name: basename(path) };
  });

  // POST /api/projects/pick-directory - open native folder picker
  app.post('/api/projects/pick-directory', async (request, reply) => {
    if (!requireTrustedProjectIdentity(request, reply)) {
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }
    const result = await _pickDirectoryImpl();
    if (result.status === 'cancelled') {
      reply.status(204);
      return;
    }
    if (result.status === 'error') {
      reply.status(500);
      return { error: result.message };
    }
    const validated = await validateNewProjectPath(
      result.path,
      isDenylistMode()
        ? 'Selected directory is under a restricted system path'
        : 'Selected directory is outside allowed roots',
    );
    if (!validated.ok) {
      reply.status(403);
      return {
        error: validated.error,
        selectedPath: result.path,
        restrictedRoots: isDenylistMode() ? getAllowedRoots() : undefined,
        allowedRoots: isDenylistMode() ? undefined : getAllowedRoots(),
      };
    }
    return { path: validated.path, name: basename(validated.path) };
  });

  // GET /api/projects/complete?prefix=src/comp&cwd=/path/to/project&limit=10
  app.get('/api/projects/complete', async (request, reply) => {
    if (!requireTrustedProjectIdentity(request, reply)) {
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }
    const query = request.query as { prefix?: string; cwd?: string; limit?: string };
    if (!query.prefix && query.prefix !== '') {
      reply.status(400);
      return { error: 'prefix parameter is required' };
    }
    const prefix = query.prefix;
    const limit = Math.min(Math.max(parseInt(query.limit || '10', 10) || 10, 1), 50);

    const cwd = query.cwd || (await resolveRecommendedProjectPath(reply));
    if (!cwd) return;
    const { parentDir, fragment } = splitProjectCompletePrefix(prefix, cwd);

    // Validate parent directory
    const validatedParent = await resolvePersistentProjectPath(parentDir);
    if (!validatedParent) {
      reply.status(403);
      return {
        error: isDenylistMode()
          ? 'Access denied: path is under a restricted system directory'
          : 'Access denied: path is outside allowed roots',
      };
    }

    try {
      const entries = await readdir(validatedParent, { withFileTypes: true });
      const results: ProjectEntry[] = [];

      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.name === 'node_modules') continue;
        if (fragment && !entry.name.startsWith(fragment)) continue;

        const childPath = resolve(validatedParent, entry.name);
        try {
          const childReal = await realpath(childPath);
          if (!isUnderAllowedRoot(childReal)) continue;
          const isDir = entry.isDirectory();
          results.push({
            name: isDir ? `${entry.name}/` : entry.name,
            path: childReal,
            isDirectory: isDir,
          });
        } catch {}
      }

      // Sort: directories first, then alphabetically within each group
      results.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      return { entries: results.slice(0, limit) };
    } catch {
      return { entries: [] };
    }
  });

  // GET /api/projects/browse?path=/some/dir - list subdirectories
  app.get('/api/projects/browse', async (request, reply) => {
    if (!requireTrustedProjectIdentity(request, reply)) {
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }
    const query = request.query as { path?: string };
    const targetPath = query.path || homedir();

    // Validate path: realpath() resolves symlinks, then boundary check
    const validatedPath = await validateProjectPath(targetPath);
    if (!validatedPath) {
      reply.status(403);
      return {
        error: isDenylistMode()
          ? 'Access denied: path is under a restricted system directory'
          : 'Access denied: path is outside allowed roots',
      };
    }

    try {
      const [entries, projectRestriction] = await Promise.all([
        readdir(validatedPath, { withFileTypes: true }),
        classifyProjectSelection(validatedPath),
      ]);
      const dirs: ProjectEntry[] = [];

      for (const entry of entries) {
        // Skip hidden dirs (., .., .git, .node_modules, etc.)
        if (entry.name.startsWith('.')) continue;
        // Skip node_modules
        if (entry.name === 'node_modules') continue;

        if (entry.isDirectory()) {
          // Resolve child realpath to prevent symlink escape in entries
          const childPath = resolve(validatedPath, entry.name);
          try {
            const childReal = await realpath(childPath);
            if (!isUnderAllowedRoot(childReal)) continue;
            dirs.push({ name: entry.name, path: childReal, isDirectory: true });
          } catch {}
        }
      }

      // Sort alphabetically
      dirs.sort((a, b) => a.name.localeCompare(b.name));

      const parentDir = getProjectBrowseParent(validatedPath);
      const canGoUp = parentDir !== null && isUnderAllowedRoot(parentDir);

      return {
        current: validatedPath,
        name: basename(validatedPath),
        parent: canGoUp ? parentDir : null,
        homePath: homedir(),
        entries: dirs,
        isWindows: process.platform === 'win32',
        projectRestriction,
      };
    } catch (err) {
      reply.status(400);
      return {
        error: `Cannot read directory: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });

  // GET /api/projects/drives - list available Windows drive letters
  // Returns [] on non-Windows. Frontend uses this to render a "此电脑" drive-picker
  // entry so users can navigate across drive letters (C: → D:) which win32.dirname
  // cannot traverse (drive root's dirname is itself).
  app.get('/api/projects/drives', async (request, reply) => {
    if (!requireTrustedProjectIdentity(request, reply)) {
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }
    const allDrives = await listAvailableDrives();
    // Filter to drives whose root is under an allowed root (project-path policy).
    const accessibleDrives = allDrives.filter((d) => isUnderAllowedRoot(d.path));
    return { drives: accessibleDrives, isWindows: process.platform === 'win32' };
  });
};
