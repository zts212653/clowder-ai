import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { windowsPowerShellEnv, windowsPowerShellPath } from '../../config/win32-fs-security.js';
import { pathsEqual } from '../project-path.js';

type StoreProgram = {
  packageName: string;
  familyName: string;
  entry: string;
};

async function physicalStoreProgram(command: string, { packageName, familyName, entry }: StoreProgram) {
  if (process.platform !== 'win32' || !isAbsolute(command)) return;
  const path = command.replaceAll('\\', '/');
  const suffix = '/' + entry;
  const parent = path.slice(0, -suffix.length).split('/');
  const publisher = familyName.slice(packageName.length + 1);
  if (
    !path.toLowerCase().endsWith(suffix.toLowerCase()) ||
    parent.at(-2)?.toLowerCase() !== 'windowsapps' ||
    !parent
      .at(-1)
      ?.toLowerCase()
      .startsWith(packageName.toLowerCase() + '_') ||
    !parent
      .at(-1)
      ?.toLowerCase()
      .endsWith('_' + publisher.toLowerCase())
  )
    return;
  const executable = await realpath(command).catch(() => undefined);
  if (!executable || !pathsEqual(executable, command) || !(await lstat(executable)).isFile()) return;
  return executable;
}

export async function verifyWindowsStoreProgram(command: string, program: StoreProgram) {
  const { packageName, familyName, entry } = program;
  if (!/^[A-Za-z0-9._-]+$/.test(packageName) || !/^[A-Za-z0-9._-]+_[A-Za-z0-9]+$/.test(familyName)) return;
  const executable = await physicalStoreProgram(command, program);
  if (!executable) return;
  // Use the registered Store publisher and installation location to establish the source.
  const result = await promisify(execFile)(
    windowsPowerShellPath(),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "(Get-AppxPackage -Name '" +
        packageName +
        "' -ErrorAction Stop | Where-Object { " +
        "$_.PackageFamilyName -eq '" +
        familyName +
        "' -and $_.SignatureKind -eq 'Store' }).InstallLocation",
    ],
    { env: windowsPowerShellEnv(), encoding: 'utf8', timeout: 5_000, windowsHide: true },
  ).catch(() => undefined);
  if (
    !result?.stdout
      .trim()
      .split(/\r?\n/)
      .some((root) => isAbsolute(root) && pathsEqual(join(root, entry), executable))
  )
    return;

  // Tie consent to the current file. This digest is computed from the user's installed program.
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(executable)) hash.update(chunk);
  const stamp = await lstat(executable, { bigint: true });
  return {
    command: executable,
    binaryDigest: hash.digest('hex'),
    async isCurrent() {
      const physical = await physicalStoreProgram(executable, program);
      if (!physical) return false;
      const present = await lstat(physical, { bigint: true });
      return (
        stamp.ino === present.ino &&
        stamp.dev === present.dev &&
        stamp.size === present.size &&
        stamp.mtimeNs === present.mtimeNs
      );
    },
  };
}
