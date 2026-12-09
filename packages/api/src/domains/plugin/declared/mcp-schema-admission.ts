import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { z } from 'zod';
import type { SharedMcpFactory } from './shared-mcp-factory.js';

export function validateMcpToolsSchema(page: unknown) {
  const parsed = ListToolsResultSchema.safeParse(page);
  if (!parsed.success) return undefined;
  const validator = new AjvJsonSchemaValidator();
  const invalid = parsed.data.tools.some((tool) => {
    try {
      validator.getValidator(tool.inputSchema);
      if (tool.outputSchema) validator.getValidator(tool.outputSchema);
      return false;
    } catch {
      return true;
    }
  });
  return invalid ? undefined : parsed.data;
}

/** Read definitions at the existing activation boundary, without a business-action client. */
export async function inspectPluginMcpSchema(factory: SharedMcpFactory) {
  let dynamic = false;
  const server = factory({
    invoke: async () => {
      dynamic = true;
      throw new Error('Dynamic MCP definitions require a live invocation');
    },
  });
  const client = new Client({ name: 'clowder-plugin-schema-admission', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const signal = AbortSignal.timeout(20_000);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport, { signal, timeout: 20_000 });
    if (dynamic) return 'dynamic' as const;
    let cursor: string | undefined;
    do {
      const rawPage = await client.request(
        { method: 'tools/list', ...(cursor ? { params: { cursor } } : {}) },
        z.unknown(),
        { signal, timeout: 20_000 },
      );
      if (dynamic) return 'dynamic' as const;
      const page = validateMcpToolsSchema(rawPage);
      if (!page) return 'tool_schema_invalid' as const;
      cursor = page.nextCursor;
    } while (cursor);
    return undefined;
  } catch (error) {
    if (dynamic) return 'dynamic' as const;
    throw error;
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}
