import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MCP_CALLBACK_ENV_KEYS,
  MCP_SESSION_ENV_KEYS,
  resolveCatCafeNodeCommand,
} from '../../../../../config/capabilities/mcp-constants.js';
import { bindPluginMcpEnvironment } from '../../../../../config/capabilities/plugin-mcp-environment.js';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { codexMcpConfigArgs, toTomlString } from './codex-config-overrides.js';
import { type CodexMcpInputPlan, captureCodexMcpInput } from './codex-mcp-input.js';

const log = createModuleLogger('codex-agent');

function writeCodexMcpEnvWrapper(spec: {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}): { command: string; args: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-codex-mcp-'));
  const wrapperPath = join(dir, 'mcp-env-wrapper.mjs');
  const specPath = join(dir, 'mcp-env-spec.json');
  writeFileSync(
    wrapperPath,
    [
      "import { spawn } from 'node:child_process';",
      "import { readFileSync, rmSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      'const specPath = process.argv[2];',
      'const wrapperPath = process.argv[1];',
      "const spec = JSON.parse(readFileSync(specPath, 'utf8'));",
      'try { rmSync(specPath, { force: true }); } catch {}',
      'const child = spawn(spec.command, spec.args ?? [], {',
      '  cwd: spec.cwd || process.cwd(),',
      '  env: { ...process.env, ...(spec.env ?? {}) },',
      "  stdio: 'inherit',",
      '});',
      'const cleanup = () => {',
      '  try { rmSync(wrapperPath, { force: true }); } catch {}',
      '  try { rmSync(dirname(wrapperPath), { recursive: true, force: true }); } catch {}',
      '};',
      "child.on('error', (err) => {",
      '  cleanup();',
      '  console.error(err?.stack || String(err));',
      '  process.exit(1);',
      '});',
      "child.on('exit', (code, signal) => {",
      '  cleanup();',
      '  if (signal) process.kill(process.pid, signal);',
      '  process.exit(code ?? 0);',
      '});',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o600 },
  );
  writeFileSync(specPath, JSON.stringify(spec), { encoding: 'utf8', mode: 0o600 });
  return { command: resolveCatCafeNodeCommand(), args: [wrapperPath, specPath] };
}

/**
 * Render the admitted MCP inputs in Codex's native format. Callback credentials
 * and one-shot wrappers are fresh for each launch; discovery stays frozen.
 * Explicit disabled shapes continue to suppress stale native config entries.
 */
export async function buildCodexMcpLaunch(
  callbackEnv?: Record<string, string>,
  workingDirectory?: string,
  frozenInput?: CodexMcpInputPlan,
): Promise<{
  args: string[];
  bearerEnv: Record<string, string>;
  declaredServerNames?: readonly string[];
  privateServers?: Record<string, Record<string, unknown>>;
}> {
  if (!callbackEnv) return { args: [], bearerEnv: {} };
  if (callbackEnv.CAT_CAFE_CREDENTIAL_FILE) {
    callbackEnv = { ...callbackEnv };
    delete callbackEnv.CAT_CAFE_CALLBACK_TOKEN;
  }
  const plan = frozenInput ?? (await captureCodexMcpInput(callbackEnv.CAT_CAFE_CAT_ID, workingDirectory));
  if (!plan.available) return { args: [], bearerEnv: {} };
  const bearerEnv: Record<string, string> = {};
  const privateServers: Record<string, Record<string, unknown>> = {};
  const args: string[] = [];
  const catId = callbackEnv.CAT_CAFE_CAT_ID;
  const allowedWorkspaceDirs = plan.allowedWorkspaceDirs;
  const resolved = plan.resolved;
  const enabledServers: string[] = [];
  const disabledServers: string[] = [];
  // F213: L4 per-invocation dummy disabled override for legacy `cat-cafe` server.
  args.push(
    '--config',
    'mcp_servers.cat-cafe.command="echo"',
    '--config',
    `mcp_servers.cat-cafe.args=[${toTomlString('legacy-shim')}]`,
    '--config',
    'mcp_servers.cat-cafe.enabled=false',
  );

  for (const s of plan.servers) {
    // Suppress disabled servers with a complete dummy shape so any stale
    // .codex/config.toml entries cannot revive. Bare `enabled=false` fails
    // Codex ≥0.142 schema validation (requires transport fields); including
    // command+args satisfies the schema — same principle as the legacy
    // `cat-cafe` shim above (L371-379).
    if (!s.enabled) {
      disabledServers.push(s.name);
      const dummyToml = /^[A-Za-z0-9_-]+$/.test(s.name) ? s.name : toTomlString(s.name);
      if (s.transport === 'streamableHttp' && s.url) {
        // URL-based disabled: emit url + enabled=false to avoid transport
        // conflict with stale config.toml URL entries — overlaying stdio
        // fields (command/args) on an existing URL TOML table causes Codex
        // CLI error "url is not supported for stdio".
        args.push(
          '--config',
          `mcp_servers.${dummyToml}.url=${toTomlString(s.url)}`,
          '--config',
          `mcp_servers.${dummyToml}.enabled=false`,
        );
      } else {
        args.push(
          '--config',
          `mcp_servers.${dummyToml}.command="echo"`,
          '--config',
          `mcp_servers.${dummyToml}.args=[${toTomlString('disabled-shim')}]`,
          '--config',
          `mcp_servers.${dummyToml}.enabled=false`,
        );
      }
      continue;
    }
    // streamableHttp: inject URL directly (Codex CLI supports `--url` / `mcp_servers.X.url`).
    // Auth: Codex uses `bearer_token_env_var` (not arbitrary headers). If the
    // descriptor has an `Authorization: Bearer <token>` header, we extract
    // the token into an env var and point `bearer_token_env_var` at it.
    if (s.transport === 'streamableHttp' && s.url) {
      enabledServers.push(s.name);
      const tomlName = /^[A-Za-z0-9_-]+$/.test(s.name) ? s.name : toTomlString(s.name);
      args.push(
        '--config',
        `mcp_servers.${tomlName}.url=${toTomlString(s.url)}`,
        '--config',
        `mcp_servers.${tomlName}.enabled=true`,
      );
      // Map Authorization: Bearer <token> → bearer_token_env_var (#1074)
      // Header lookup is case-insensitive (HTTP headers are case-insensitive per RFC 7230).
      const rawAuthHeader = s.headers
        ? Object.entries(s.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1]
        : undefined;
      if (rawAuthHeader) {
        // Ordinary environment references were expanded once during capture.
        const authHeader = rawAuthHeader;
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
        if (bearerMatch) {
          // Env var name must be collision-proof: distinct MCP names that differ
          // only by punctuation (e.g. `foo-bar` vs `foo_bar`) would otherwise
          // map to the same env var, routing one server's token to another.
          // Append a short stable hash of the raw name for uniqueness.
          const sanitized = s.name.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
          const hash = createHash('sha256').update(s.name).digest('hex').slice(0, 8);
          const envVarName = `CAT_CAFE_MCP_BEARER_${sanitized}_${hash}`;
          bearerEnv[envVarName] = bearerMatch[1];
          args.push('--config', `mcp_servers.${tomlName}.bearer_token_env_var=${toTomlString(envVarName)}`);
        }
      }
      continue;
    }

    let cmd: string | undefined;
    let cmdArgs: string[] | undefined;
    let envEntries: Record<string, string> | undefined;
    const isCatCafe = s.catCafe;
    const workingDir = s.workingDir;
    cmd = s.command;
    cmdArgs = s.args;
    if (!isCatCafe) envEntries = s.plugin ? bindPluginMcpEnvironment(s.env ?? {}, callbackEnv) : s.env;
    if (!cmd) continue;
    if (s.source === 'plugin' && callbackEnv.CAT_CAFE_MCP_TRANSPORT === 'shared') {
      // Preserve the captured launch identity until Host nomination in private RPC.
      privateServers[s.name] = {
        command: cmd,
        args: cmdArgs ?? [],
        ...(envEntries ? { env: envEntries } : {}),
        ...(workingDir ? { cwd: workingDir } : {}),
        enabled: true,
      };
      enabledServers.push(s.name);
      continue;
    }
    if (envEntries) {
      // Pooled replacement hosts rebind session paths through server.env.
      // A frozen wrapper copy would override the newly bound credential file.
      const wrapperEnv = { ...envEntries };
      for (const key of MCP_SESSION_ENV_KEYS) delete wrapperEnv[key];
      const wrapped = writeCodexMcpEnvWrapper({
        command: cmd,
        args: cmdArgs ?? [],
        env: wrapperEnv,
        ...(workingDir ? { cwd: workingDir } : {}),
      });
      cmd = wrapped.command;
      cmdArgs = wrapped.args;
    }
    enabledServers.push(s.name);

    const tomlName = /^[A-Za-z0-9_-]+$/.test(s.name) ? s.name : toTomlString(s.name);
    args.push(
      '--config',
      `mcp_servers.${tomlName}.command=${toTomlString(cmd)}`,
      '--config',
      `mcp_servers.${tomlName}.args=[${(cmdArgs ?? []).map(toTomlString).join(', ')}]`,
      '--config',
      `mcp_servers.${tomlName}.enabled=true`,
    );
    for (const key of MCP_SESSION_ENV_KEYS) {
      const value = envEntries?.[key];
      if (value) args.push('--config', `mcp_servers.${tomlName}.env.${key}=${toTomlString(value)}`);
    }
    if (isCatCafe) {
      args.push('--config', `mcp_servers.${tomlName}.default_tools_approval_mode="approve"`);
      args.push('--config', `mcp_servers.${tomlName}.env.ALLOWED_WORKSPACE_DIRS=${toTomlString(allowedWorkspaceDirs)}`);
      for (const key of [...MCP_CALLBACK_ENV_KEYS, ...MCP_SESSION_ENV_KEYS]) {
        const value = callbackEnv[key];
        if (value) args.push('--config', `mcp_servers.${tomlName}.env.${key}=${toTomlString(value)}`);
      }
    }
  }
  log.debug(
    {
      provider: 'codex',
      catId,
      resolvedFrom: resolved ? 'capabilities.json' : 'fallback',
      enabledServers,
      disabledServers,
      totalArgs: args.length,
    },
    '#712: MCP invoke-time injection',
  );
  return {
    args: codexMcpConfigArgs(args, callbackEnv),
    bearerEnv,
    privateServers,
    declaredServerNames: [...new Set(enabledServers)].sort(),
  };
}
