import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveMemberMcp } from '../../../dist/config/capabilities/agent-mcp/resolved-member-mcp.js';

test('a clean instance with an empty persisted config still receives the Cat Cafe MCP family', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'clean-state-capabilities-'));
  const workspace = await mkdtemp(join(tmpdir(), 'clean-state-workspace-'));
  const previous = process.env.CAT_CAFE_CONFIG_ROOT;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previous;
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });
  await mkdir(join(root, '.cat-cafe'));
  await writeFile(join(root, '.cat-cafe', 'capabilities.json'), JSON.stringify({ version: 2, capabilities: [] }));
  process.env.CAT_CAFE_CONFIG_ROOT = root;

  const plan = await resolveMemberMcp({
    binaryRoot: process.cwd(),
    catId: 'new-clean-member',
    workingDirectory: workspace,
  });
  assert.ok(plan.servers.some(({ name, catCafe }) => name === 'cat-cafe-collab' && catCafe));
  assert.ok(plan.servers.some(({ name }) => name === 'cat-cafe-memory'));
  assert.ok(plan.servers.every(({ enabled }) => enabled !== false));
});
