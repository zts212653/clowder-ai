import { createHash } from 'node:crypto';
import type { McpServerDescriptor } from '@cat-cafe/shared';
import { verifyWindowsStoreProgram } from '../utils/native-cli/windows-store-program.js';

const desktopProgram = {
  packageName: 'OpenAI.Codex',
  familyName: 'OpenAI.Codex_2p2nqsd0c76g0',
  entry: 'app/resources/cua_node/bin/node_repl.exe',
};

export async function admitCodexNativeRepl(
  server: McpServerDescriptor & { readonly legacyCodexDiscovery?: true },
  cwd: string,
  helper: string,
) {
  if (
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
    server.workingDir !== undefined
  )
    throw new Error('Codex V2: frozen legacy Node REPL launch is outside its exact grant');
  const program = await verifyWindowsStoreProgram(server.command, desktopProgram);
  if (!program)
    throw new Error(
      'Codex V2: legacy Node REPL executable is outside its approved source. Use the registered Codex Desktop installation.',
    );

  const variables = Object.entries(server.env ?? {}).map(([name, value]) => [name.toUpperCase(), value] as const);
  const normalized = Object.fromEntries(variables);
  const names = Object.keys(normalized).sort();
  const frozenEnvironment = createHash('sha256')
    .update(JSON.stringify(names.map((name) => [name, normalized[name]])))
    .digest('hex');
  const slots = Object.fromEntries(names.map((name, index) => [name, 'CLOWDER_NATIVE_MCP_SLOT_' + index]));
  const env = Object.fromEntries(names.map((name) => [slots[name], normalized[name]]));
  const { command, binaryDigest } = program;
  const captured = JSON.stringify(server);
  return {
    recipe: { command, cwd, helper, slots },
    env,
    fingerprint: createHash('sha256')
      .update(JSON.stringify([binaryDigest, command.toLowerCase(), cwd.toLowerCase(), frozenEnvironment]))
      .digest('hex'),
    binaryDigest,
    async isCurrent(current: typeof server) {
      return JSON.stringify(current) === captured && (await program.isCurrent());
    },
  };
}
