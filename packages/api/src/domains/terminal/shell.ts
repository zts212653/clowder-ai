import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export interface TerminalShell {
  file: string;
  args: string[];
}

export function resolveTerminalShell(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  pathExists: (path: string) => boolean = existsSync,
): TerminalShell {
  if (platform === 'win32') {
    const pathDirectories = (env.PATH ?? env.Path ?? '')
      .split(';')
      .map((directory) => directory.trim().replace(/^"+|"+$/g, ''))
      .filter(Boolean);
    const pwsh = pathDirectories.map((directory) => win32.join(directory, 'pwsh.exe')).find(pathExists);
    if (pwsh) return { file: pwsh, args: ['-NoLogo'] };

    const powershell = pathDirectories.map((directory) => win32.join(directory, 'powershell.exe')).find(pathExists);
    if (powershell) return { file: powershell, args: ['-NoLogo'] };

    return { file: env.COMSPEC || 'cmd.exe', args: [] };
  }

  return { file: env.SHELL || '/bin/sh', args: [] };
}
