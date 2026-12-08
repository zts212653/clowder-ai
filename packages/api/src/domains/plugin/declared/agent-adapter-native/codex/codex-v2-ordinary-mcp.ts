/** Carry shared HTTP credentials through native config by reference, with no shell inheritance. */
export function projectCodexV2OrdinaryHttpMcp(
  servers: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  existingShellExclusions: readonly string[],
) {
  const env: Record<string, string> = {};
  const mcpServers = Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (server.enabled === false) return [name, { command: 'echo', args: ['disabled-shim'], enabled: false }];
      const { http_headers, ...config } = server;
      if (
        typeof config.url !== 'string' ||
        config.command !== undefined ||
        config.env !== undefined ||
        config.env_http_headers !== undefined
      )
        throw new Error('codex_v2_mcp_transport_unavailable');
      if (http_headers === undefined) return [name, config];
      if (!http_headers || typeof http_headers !== 'object' || Array.isArray(http_headers))
        throw new Error('codex_v2_mcp_invalid_header');
      const references = Object.fromEntries(
        Object.entries(http_headers).map(([header, value]) => {
          if (typeof value !== 'string') throw new Error('codex_v2_mcp_invalid_header');
          const ref = `CLOWDER_CODEX_V2_MCP_HEADER_${Object.keys(env).length}`;
          env[ref] = value;
          return [header, ref];
        }),
      );
      return [name, { ...config, env_http_headers: references }];
    }),
  );
  return {
    config: {
      mcp_servers: mcpServers,
      shell_environment_policy: { exclude: [...existingShellExclusions, ...Object.keys(env)] },
    },
    env,
  };
}
