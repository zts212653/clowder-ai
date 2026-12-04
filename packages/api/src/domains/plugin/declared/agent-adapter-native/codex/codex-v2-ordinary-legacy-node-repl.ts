import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServerDescriptor } from '@cat-cafe/shared';

// Additional binary admitted by this Windows migration's verified native profile and legacy discovery.
// This is deliberately not an executable allowlist for normal external MCP configuration.
const migrationBinary = 'bba3ffbf8710a91f6fef2d5c4be898326a856ecacb4025b6a2ae81e5e0c975ba';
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

async function isApprovedProgram(command: string): Promise<boolean> {
  if (!isAbsolute(command) || basename(command).toLowerCase() !== 'node_repl.exe') return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(command)) hash.update(chunk);
  return hash.digest('hex') === migrationBinary;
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
    keys.some((key, index) => key !== names[index]) ||
    !(await isApprovedProgram(server.command))
  )
    throw new Error('Codex V2 canary: frozen legacy Node REPL launch is outside its exact grant');
  const command = await realpath(server.command);
  const prefix = launchPrefix + randomUUID().replaceAll('-', '') + '_';
  const aliases = {
    ...Object.fromEntries(keys.map((key) => [prefix + key, env[key]!])),
    [prefix + 'DIGEST']: frozenEnvironment,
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
      .update(JSON.stringify([migrationBinary, command.toLowerCase(), cwd.toLowerCase(), frozenEnvironment]))
      .digest('hex'),
    binaryDigest: migrationBinary,
  };
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === launchFile.toLowerCase()) {
  const [command, prefix, ...unexpected] = process.argv.slice(2);
  if (!command || !prefix || unexpected.length || !/^CLOWDER_CODEX_V2_NODE_REPL_[a-f0-9]{32}_$/u.test(prefix))
    throw new Error('Legacy Node REPL launch scope unavailable');
  const selected = keys.map((key) => [key, process.env[prefix + key]] as const);
  if (
    createHash('sha256').update(JSON.stringify(selected)).digest('hex') !== process.env[prefix + 'DIGEST'] ||
    !(await isApprovedProgram(command))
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
