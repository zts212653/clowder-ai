#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Run from the checkout being verified, after building that checkout's MCP package.
// The reviewed manifest owns retired identities; never infer them from today's registry.
const [manifestArgument, entryArgument = 'packages/mcp-server/dist/index.js'] = process.argv.slice(2);
assert(manifestArgument, 'usage: node probe-retired-tools.mjs <manifest.json> [entry.js]');
const manifestPath = resolve(manifestArgument);
const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes);
assert(Array.isArray(manifest.retiredNames) && manifest.retiredNames.length > 0, 'manifest must freeze retiredNames');
assert(manifest.retiredNames.every((name) => typeof name === 'string' && /^cat_cafe_[a-z0-9_]+$/.test(name)));
const entry = resolve(entryArgument);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry],
  cwd: process.cwd(),
  stderr: 'pipe',
  env: Object.fromEntries(Object.entries(process.env).filter((entry) => typeof entry[1] === 'string')),
});
const client = new Client({ name: 'cat-cafe-retirement-probe', version: '1' });
const report = {
  observedAt: new Date().toISOString(),
  cwd: process.cwd(),
  entry,
  entrySha256: createHash('sha256').update(readFileSync(entry)).digest('hex'),
  manifestPath,
  manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
  toolNames: [],
  rejections: [],
};
try {
  await client.connect(transport);
  report.toolNames = (await client.listTools()).tools.map((tool) => tool.name).sort();
  for (const name of manifest.retiredNames) {
    // Never execute a name still advertised: a generic retirement probe cannot assume it is inert.
    assert(!report.toolNames.includes(name), `Retired name still advertised: ${name}`);
    const result = await client.callTool({ name, arguments: {} });
    report.rejections.push({ name, result });
    assert.equal(result.isError, true, `Retired name accepted: ${name}`);
    assert.match(result.content.find((item) => item.type === 'text')?.text ?? '', /not found|unknown tool/i);
  }
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  await client.close();
  await transport.close();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
