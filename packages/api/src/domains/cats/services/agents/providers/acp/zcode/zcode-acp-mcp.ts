/**
 * ACP → ZCode native MCP descriptor translation.
 *
 * The native app-server accepts the same two transports ACP carries, but with
 * its own strict shapes: stdio servers have NO `type` field and `env`/`headers`
 * are `Array<{name,value}>` (not objects). Passing an ACP descriptor through
 * unchanged fails native Zod validation, which is why ZCode previously had to
 * drop the whole list. Members now receive the ordinary family MCP surface
 * (cat-cafe-collab/memory/signals/…), so each descriptor is translated field by
 * field and anything malformed fails closed instead of being silently skipped.
 */

export type ZcodeNativeMcpServer =
  | {
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }
  | {
      name: string;
      type: 'http' | 'sse';
      url: string;
      headers: Array<{ name: string; value: string }>;
    };

function entries(value: unknown, label: string): Array<{ name: string; value: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`ZCode native MCP ${label} must be an array`);
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error(`ZCode native MCP ${label} entry is not an object`);
    const entry = raw as Record<string, unknown>;
    if (typeof entry.name !== 'string' || !entry.name.trim()) {
      throw new Error(`ZCode native MCP ${label} entry name is missing`);
    }
    if (typeof entry.value !== 'string') throw new Error(`ZCode native MCP ${label} entry value is missing`);
    return { name: entry.name, value: entry.value };
  });
}

/** Translate the ACP `mcpServers` list into the native session schema. */
export function toZcodeNativeMcpServers(value: unknown): ZcodeNativeMcpServer[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('ZCode session mcpServers must be an array');
  const servers = value.map((raw): ZcodeNativeMcpServer => {
    if (!raw || typeof raw !== 'object') throw new Error('ZCode session mcpServers entry is not an object');
    const server = raw as Record<string, unknown>;
    const name = typeof server.name === 'string' ? server.name.trim() : '';
    if (!name) throw new Error('ZCode session mcpServers entry name is missing');
    if (server.type === 'http' || server.type === 'sse') {
      if (typeof server.url !== 'string' || !server.url.trim()) {
        throw new Error(`ZCode native MCP ${name} is missing its url`);
      }
      return { name, type: server.type, url: server.url, headers: entries(server.headers, `${name}.headers`) };
    }
    if (typeof server.command !== 'string' || !server.command.trim()) {
      throw new Error(`ZCode native MCP ${name} is missing its command`);
    }
    if (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== 'string')) {
      throw new Error(`ZCode native MCP ${name} args must be a string array`);
    }
    return {
      name,
      command: server.command,
      args: [...server.args],
      env: entries(server.env, `${name}.env`),
    };
  });
  const names = new Set(servers.map((server) => server.name));
  if (names.size !== servers.length) throw new Error('ZCode session mcpServers contains duplicate names');
  return servers;
}
