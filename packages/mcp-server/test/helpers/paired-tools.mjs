import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { run, tools, watcher } from '../../.tmp/integration-tests/index.mjs';
import { availableTools, parseToolsetEnv, registerFullToolset } from '../../dist/server-toolsets.js';

export function pairedContribution(signal = new AbortController().signal) {
  return { tools, run, watcher, current: () => !signal.aborted };
}

export function pairedTools() {
  return availableTools({ contribution: pairedContribution() });
}

export function pairedServer() {
  const server = new McpServer({ name: 'paired-test', version: '1' });
  registerFullToolset(server, { ...parseToolsetEnv(), contribution: pairedContribution() });
  return server;
}
