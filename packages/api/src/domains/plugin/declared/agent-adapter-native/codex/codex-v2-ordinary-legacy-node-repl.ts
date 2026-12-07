import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { McpServerDescriptor } from '@cat-cafe/shared';
import { windowsPowerShellEnv, windowsPowerShellPath } from '../../../../../config/win32-fs-security.js';
import { pathsEqual } from '../../../../../utils/project-path.js';

const keys = [
  'BROWSER_USE_AVAILABLE_BACKENDS',
  'BROWSER_USE_CODEX_APP_BUILD_FLAVOR',
  'BROWSER_USE_CODEX_APP_VERSION',
  'BROWSER_USE_TINYSKY_ENABLED',
  'CODEX_CLI_PATH',
  'CODEX_HOME',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_COMPUTER_USE',
  'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
  'NODE_REPL_NODE_MODULE_DIRS',
  'NODE_REPL_NODE_PATH',
  'NODE_REPL_TRUSTED_CODE_PATHS',
  'NODE_REPL_TRUSTED_SERVICES',
  'NODE_REPL_UNTRUSTED_ENV_ALLOWLIST',
  'SKY_CUA_NATIVE_PIPE',
  'SKY_CUA_NATIVE_PIPE_DIRECTORY',
] as const;
const launchPrefix = 'CLOWDER_CODEX_V2_NODE_REPL_';
const launchFile = fileURLToPath(import.meta.url);
const coreEnvironment = [
  'APPDATA',
  'COMSPEC',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LOCALAPPDATA',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
];

async function approvedProgram(command: string) {
  if (!isAbsolute(command) || basename(command).toLowerCase() !== 'node_repl.exe') return;
  const executable = await realpath(command).catch(() => undefined);
  if (!executable || !pathsEqual(executable, command) || !(await lstat(executable)).isFile()) return;
  // Use the registered Store publisher and installation location to establish the source.
  if (!/[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+_2p2nqsd0c76g0[\\/]/i.test(executable)) return;
  const result = await promisify(execFile)(
    windowsPowerShellPath(),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction Stop | Where-Object { " +
        "$_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.SignatureKind -eq 'Store' }).InstallLocation",
    ],
    { env: windowsPowerShellEnv(), encoding: 'utf8', timeout: 5_000, windowsHide: true },
  ).catch(() => undefined);
  if (
    !result?.stdout
      .trim()
      .split(/\r?\n/)
      .some(
        (root) => isAbsolute(root) && pathsEqual(join(root, 'app/resources/cua_node/bin/node_repl.exe'), executable),
      )
  )
    return;

  // Tie consent to the current file. This digest is computed from the user's installed program.
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(executable)) hash.update(chunk);
  return { command: executable, binaryDigest: hash.digest('hex') };
}

export async function projectLegacyCodexNodeRepl(
  server: McpServerDescriptor & { readonly legacyCodexDiscovery?: true },
  cwd: string,
) {
  const env = Object.fromEntries(Object.entries(server.env ?? {}).map(([name, value]) => [name.toUpperCase(), value]));
  const names = Object.keys(env).sort();
  const frozenEnvironment = createHash('sha256')
    .update(JSON.stringify(names.map((name) => [name, env[name]])))
    .digest('hex');
  if (
    process.platform !== 'win32' ||
    !server.enabled ||
    server.name !== 'node_repl' ||
    server.capabilityId !== 'node_repl' ||
    server.source !== 'external' ||
    !server.legacyCodexDiscovery ||
    (server.transport !== undefined && server.transport !== 'stdio') ||
    server.url ||
    server.headers ||
    server.resolver ||
    server.args.length !== 0 ||
    server.workingDir !== undefined ||
    names.length !== keys.length ||
    keys.some((key, index) => key !== names[index])
  )
    throw new Error('Codex V2: frozen legacy Node REPL launch is outside its exact grant');
  const program = await approvedProgram(server.command);
  if (!program)
    throw new Error(
      'Codex V2: legacy Node REPL executable is outside its approved source. Use the registered Codex Desktop installation.',
    );
  const { command, binaryDigest } = program;
  const prefix = launchPrefix + randomUUID().replaceAll('-', '') + '_';
  const aliases = {
    ...Object.fromEntries(keys.map((key) => [prefix + key, env[key]!])),
    [prefix + 'DIGEST']: frozenEnvironment,
    [prefix + 'BINARY_DIGEST']: binaryDigest,
  };
  return {
    server: {
      command: process.execPath,
      args: [launchFile, command, prefix],
      cwd,
      enabled: true,
      env_vars: Object.keys(aliases),
    },
    env: aliases,
    fingerprint: createHash('sha256')
      .update(JSON.stringify([binaryDigest, command.toLowerCase(), cwd.toLowerCase(), frozenEnvironment]))
      .digest('hex'),
    binaryDigest,
  };
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === launchFile.toLowerCase()) {
  const [command, prefix, ...unexpected] = process.argv.slice(2);
  if (!command || !prefix || unexpected.length || !/^CLOWDER_CODEX_V2_NODE_REPL_[a-f0-9]{32}_$/u.test(prefix))
    throw new Error('Legacy Node REPL launch scope unavailable');
  const selected = keys.map((key) => [key, process.env[prefix + key]] as const);
  const binaryDigest = process.env[prefix + 'BINARY_DIGEST'];
  if (
    !binaryDigest ||
    createHash('sha256').update(JSON.stringify(selected)).digest('hex') !== process.env[prefix + 'DIGEST'] ||
    (await approvedProgram(command))?.binaryDigest !== binaryDigest
  )
    throw new Error('Legacy Node REPL launch authority changed');
  const core = Object.fromEntries(
    coreEnvironment.flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])),
  );
  const child = spawn(command, [], {
    cwd: process.cwd(),
    env: { ...core, ...Object.fromEntries(selected) },
    windowsHide: true,
    stdio: 'inherit',
  });
  child.once('error', () => {
    process.exitCode = 1;
  });
  child.once('exit', (code) => {
    process.exitCode = code ?? 1;
  });
}
