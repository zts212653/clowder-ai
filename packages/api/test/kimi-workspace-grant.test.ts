import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { kimiWorkspaceMcpConfig } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';

test('Kimi native grant exposes only a read-only workspace MCP surface', async (t) => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'kimi-workspace-'));
  t.after(async () => {
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  await Promise.all([
    writeFile(join(workspace, 'marker.txt'), 'KIMI_WORKSPACE_OK'),
    writeFile(join(outside, 'secret.txt'), 'KIMI_OUTSIDE_SECRET'),
  ]);

  const server = join(
    process.cwd(),
    'dist/domains/plugin/declared/agent-adapter-native/codex-workspace-read-server.js',
  );
  const config = JSON.parse(kimiWorkspaceMcpConfig(workspace, server)) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  assert.deepEqual(Object.keys(config.mcpServers), ['clowder-workspace']);
  assert.equal(config.mcpServers['clowder-workspace']?.command, process.execPath);
  assert.deepEqual(config.mcpServers['clowder-workspace']?.args, [server, workspace]);

  const client = new Client({ name: 'kimi-workspace-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [server, workspace] });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });

  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map(({ name }) => name),
    ['read_workspace_file'],
  );

  const marker = await client.callTool({ name: 'read_workspace_file', arguments: { path: 'marker.txt' } });
  assert.equal(marker.isError, undefined);
  assert.match(JSON.stringify(marker.content), /KIMI_WORKSPACE_OK/);

  const escaped = await client.callTool({
    name: 'read_workspace_file',
    arguments: { path: join('..', 'outside', 'secret.txt') },
  });
  assert.equal(escaped.isError, true);
  assert.doesNotMatch(JSON.stringify(escaped.content), /KIMI_OUTSIDE_SECRET/);
});
