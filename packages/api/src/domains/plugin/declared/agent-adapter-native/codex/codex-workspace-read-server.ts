import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { isPathUnderRoots } from '../../../../../utils/project-path.js';

const [workspace] = process.argv.slice(2);
if (!workspace || !isAbsolute(workspace) || (await realpath(workspace)) !== workspace) {
  throw new Error('Codex workspace is unavailable');
}

const server = new McpServer({ name: 'clowder-workspace', version: '1.0.0' });
server.registerTool(
  'read_workspace_file',
  {
    description: 'Read a UTF-8 text file within the current conversation workspace.',
    inputSchema: { path: z.string().min(1).describe('Path in the current workspace') },
    annotations: { readOnlyHint: true },
  },
  async ({ path }) => {
    const target = resolve(workspace, path);
    if (!isPathUnderRoots(target, [workspace])) throw new Error('Path is outside the workspace');
    const physical = await realpath(target);
    if (!isPathUnderRoots(physical, [workspace])) throw new Error('Path is outside the workspace');
    const file = await open(physical, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const limit = 64 * 1024;
      const info = await file.stat();
      if (!info.isFile() || info.size > limit) throw new Error('Expected a regular text file of at most 64 KiB');
      const bytes = Buffer.alloc(limit + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead > limit) throw new Error('Expected a text file of at most 64 KiB');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
      return { content: [{ type: 'text', text }] };
    } finally {
      await file.close();
    }
  },
);
await server.connect(new StdioServerTransport());
