import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { Ajv } from 'ajv';
import type { FormatsPlugin } from 'ajv-formats';
import { z } from 'zod';
import type { SharedMcpFactory } from './shared-mcp-factory.js';

const addFormats = createRequire(import.meta.url)('ajv-formats') as FormatsPlugin;
const ajv = new Ajv({ strict: false, validateSchema: false, allErrors: true, addUsedSchema: false });
addFormats(ajv);
const validator = new AjvJsonSchemaValidator(ajv);

export function validateMcpToolsSchema(page: unknown) {
  const parsed = ListToolsResultSchema.safeParse(page);
  if (!parsed.success) return undefined;
  try {
    parsed.data.tools.forEach(({ inputSchema, outputSchema }) => {
      validator.getValidator(inputSchema);
      if (outputSchema) validator.getValidator(outputSchema);
    });
    return parsed.data;
  } catch {
    return undefined;
  } finally {
    // Release this page's compiled schemas while keeping Ajv's built-in schemas.
    ajv.removeSchema();
  }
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
