import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const kimiWorkspaceWriter = 'write_workspace_file';
export const kimiWorkspaceMcpName = 'clowder-workspace';
export const kimiWorkspaceWriterId = 'mcp__clowder-workspace__write_workspace_file';

export async function openKimiWorkspaceMcp(write: (input: { path: string; content: string }) => Promise<boolean>) {
  const token = randomUUID();
  const listener = createServer(async (request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(404).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    const mcp = new McpServer({ name: kimiWorkspaceMcpName, version: '1.0.0' });
    mcp.registerTool(
      kimiWorkspaceWriter,
      {
        description: 'Request approval to create a new UTF-8 file within this conversation workspace.',
        inputSchema: { path: z.string().min(1).max(512), content: z.string().max(8000) },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      async (input) => {
        const written = await write(input);
        return { content: [{ type: 'text', text: written ? 'Workspace file created' : 'Workspace write declined' }] };
      },
    );
    response.once('close', () => void mcp.close());
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Kimi workspace MCP listener is unavailable');
  return {
    server: {
      type: 'http' as const,
      name: kimiWorkspaceMcpName,
      url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    },
    close() {
      listener.close();
      listener.closeAllConnections();
    },
  };
}
