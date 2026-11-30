import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './worktree-reaper-probes.mjs';

/** Probe only the selected checkout and its private git directory. Command lines never leave PowerShell. */
export function windowsWorktreeBusy(path) {
  const system = process.env.SystemRoot;
  if (!system || !isAbsolute(system)) return null;
  const metadata = git(path, ['rev-parse', '--absolute-git-dir']);
  if (!metadata.ok) return null;
  const executable = join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = fileURLToPath(new URL('./worktree-windows-occupancy.ps1', import.meta.url));
  const result = spawnSync(
    executable,
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      script,
      '-Root',
      normalize(path),
      '-Metadata',
      normalize(metadata.out.trim()),
      '-Observer',
      String(process.pid),
    ],
    {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
      env: { ...process.env, PSModulePath: join(dirname(executable), 'Modules') },
    },
  );
  if (result.status !== 0) return null;
  try {
    const { state } = JSON.parse(result.stdout);
    return state === 'busy' ? true : state === 'idle' ? false : null;
  } catch {
    return null;
  }
}
