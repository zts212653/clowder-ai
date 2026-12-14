import { parse as parseToml } from 'smol-toml';
import { materializeMemberHttpMcp } from '../../dist/config/capabilities/managed-mcp-config.js';

export async function codexMcpThreadConfigFromSources(sources, callback) {
  const native = await materializeMemberHttpMcp(sources, callback);
  return {
    mcp_servers: Object.fromEntries(
      Object.entries(native).map(([name, server]) => {
        if (server.type !== 'http') return [name, server];
        const { type, headers, ...config } = server;
        return [name, { ...config, ...(headers && { http_headers: headers }) }];
      }),
    ),
  };
}

/** Convert generated CLI assignments into the same config used by app-server. */
export function codexConfigObjectFromArgs(args) {
  let config = {};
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

export function mergeCodexConfig(base, overlay) {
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

export function isCodexConfigObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
