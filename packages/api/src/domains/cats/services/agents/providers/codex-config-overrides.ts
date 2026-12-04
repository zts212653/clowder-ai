import { parse as parseToml } from 'smol-toml';
import {
  bindManagedMcpStdioConfig,
  materializeNativeMcpHttp,
} from '../../../../../config/capabilities/managed-mcp-config.js';
import { isSharedBrowserStdioServer } from '../../../../browser/shared-browser-descriptor.js';

/**
 * Codex deep-merges thread config over its own config files, and those may already hold a stdio
 * table of the same name (the account `~/.codex/config.toml` had `[mcp_servers.playwright]`).
 * Adding `url` to it makes Codex refuse to load (2026-11-09 incident), and a key cannot be removed
 * by an override. So the shared browser gets its own name, and the original name stays a complete
 * stdio table with `enabled = false`: valid whether or not Codex already has that table.
 */
export const CODEX_SHARED_BROWSER_SUFFIX = '_shared';

export function codexSharedBrowserServerName(name: string): string {
  return `${name}${CODEX_SHARED_BROWSER_SUFFIX}`;
}

/**
 * The server names Codex actually registers from `threadConfig`: a shared-browser name whose original
 * table was disabled is replaced by its `_shared` name. Request evidence and schema delivery must
 * name the server that provides the tools, never the disabled stub (Sol5.6 #6888 R1).
 */
export function codexDeclaredServerNames(
  names: readonly string[],
  threadConfig: Record<string, unknown> | undefined,
): string[] {
  const servers = isCodexConfigObject(threadConfig?.mcp_servers) ? threadConfig.mcp_servers : {};
  const effective = names.map((name) => {
    const original = servers[name];
    const renamed = codexSharedBrowserServerName(name);
    const shared = servers[renamed];
    return isCodexConfigObject(original) && original.enabled === false && isCodexConfigObject(shared) ? renamed : name;
  });
  return [...new Set(effective)].sort();
}

/** Native headers belong to the private thread RPC, never the CLI assignment. */
export async function codexNativeMcpThreadConfig(
  args: readonly string[],
  callback: Record<string, string>,
  privateServers: Record<string, Record<string, unknown>> = {},
): Promise<Record<string, unknown>> {
  const config = codexConfigObjectFromArgs(args);
  const servers = isCodexConfigObject(config.mcp_servers) ? config.mcp_servers : {};
  const records = Object.fromEntries(
    Object.entries(servers).filter(([, server]) => isCodexConfigObject(server)),
  ) as Record<string, Record<string, unknown>>;
  // Raw plugin launches stay off argv and still pass the existing exact Host matcher.
  const sources = { ...records, ...privateServers };
  const native = await materializeNativeMcpHttp(sources, callback);
  return {
    mcp_servers: Object.fromEntries(
      Object.entries(native).flatMap(([name, server]) => {
        if (server.type !== 'http') return [[name, server]];
        const { type: _type, headers, ...rest } = server;
        const http = { ...rest, ...(headers ? { http_headers: headers } : {}) };
        const source = sources[name];
        if (!source || !isSharedBrowserStdioServer(source)) return [[name, http]];
        return [
          [name, { command: source.command, args: source.args, enabled: false }],
          [codexSharedBrowserServerName(name), http],
        ];
      }),
    ),
  };
}

/** Remove only generated MCP assignments after transferring them to private RPC. */
export function withoutCodexMcpAssignments(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--config' || args[i] === '-c') && /^mcp_servers(?:\.|=)/.test(args[i + 1] ?? '')) {
      i++;
      continue;
    }
    result.push(args[i]!);
  }
  return result;
}

export function toTomlString(value: string): string {
  const escaped = value.replace(/[\u0000-\u001f\u007f"\\]/g, (char) => {
    switch (char) {
      case '\\':
        return '\\\\';
      case '"':
        return '\\"';
      case '\b':
        return '\\b';
      case '\t':
        return '\\t';
      case '\n':
        return '\\n';
      case '\f':
        return '\\f';
      case '\r':
        return '\\r';
      default:
        return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
  return `"${escaped}"`;
}

/** Convert generated CLI assignments into the same config used by app-server. */
export function codexConfigObjectFromArgs(args: readonly string[]): Record<string, unknown> {
  let config: Record<string, unknown> = {};
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--config' && args[index] !== '-c') continue;
    const assignment = args[index + 1];
    if (assignment !== undefined) {
      config = mergeCodexConfig(config, parseToml(assignment));
      index++;
    }
  }
  return config;
}

export function mergeCodexConfig(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const previous = merged[key];
    Object.defineProperty(merged, key, {
      value: isCodexConfigObject(previous) && isCodexConfigObject(value) ? mergeCodexConfig(previous, value) : value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return merged;
}

export function isCodexConfigObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Codex splits override keys at every dot, including dots inside quoted names.
 * A single root value preserves the server keys without changing their identity.
 * Bare-name configurations retain their existing override form and precedence.
 */
export function codexMcpConfigArgs(args: readonly string[], callbackEnv: Record<string, string> = {}): string[] {
  return transformCodexMcpConfig(args, (server) => bindManagedMcpStdioConfig(server, callbackEnv));
}

/** Normalize the direct private plugin launch without altering its transport. */
export function normalizeCodexMcpConfigArgs(args: readonly string[]): string[] {
  return transformCodexMcpConfig(args, (server) => server);
}

function transformCodexMcpConfig(
  args: readonly string[],
  transform: (server: Record<string, unknown>, name: string) => Record<string, unknown>,
): string[] {
  if (!args.some((argument) => argument.startsWith('mcp_servers'))) return [...args];
  let config: Record<string, unknown> = {};
  const retained: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const expression = args[index + 1];
    if (args[index] !== '--config' || !expression?.match(/^mcp_servers(?:\.|=)/)) {
      retained.push(args[index]);
      continue;
    }
    const overlay = parseToml(expression);
    if (!isCodexConfigObject(overlay.mcp_servers)) throw new Error('codex_mcp_config_invalid');
    // An explicit root assignment replaces the preceding table, as the CLI does.
    config = expression.startsWith('mcp_servers=') ? overlay : mergeCodexConfig(config, overlay);
    index++;
  }
  const servers = isCodexConfigObject(config.mcp_servers) ? config.mcp_servers : {};
  const bound = Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      isCodexConfigObject(server) ? transform(server, name) : server,
    ]),
  );
  if (
    !args.some((arg) => arg.startsWith('mcp_servers."')) &&
    Object.entries(servers).every(([name, server]) => bound[name] === server)
  )
    return [...args];
  return [...retained, '--config', `mcp_servers=${inlineToml(bound)}`];
}

export function inlineToml(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return String(value);
  if (Array.isArray(value)) return `[${value.map(inlineToml).join(',')}]`;
  if (isCodexConfigObject(value)) {
    return `{${Object.entries(value)
      .map(([key, entry]) => `${JSON.stringify(key)}=${inlineToml(entry)}`)
      .join(',')}}`;
  }
  throw new Error('codex_mcp_config_value_unsupported');
}
