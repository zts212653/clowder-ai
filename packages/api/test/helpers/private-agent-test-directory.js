import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenWin32PrivateDirectoryAcl } from '../../dist/config/win32-fs-security.js';

export function makePrivateAgentTestDirectory(prefix) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  if (process.platform === 'win32') {
    // Temp can add explicit entries to new directories. Reset the fixture before hardening it.
    execFileSync('icacls.exe', [directory, '/reset'], { windowsHide: true });
    hardenWin32PrivateDirectoryAcl(directory);
  }
  return directory;
}
