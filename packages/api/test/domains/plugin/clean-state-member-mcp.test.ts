import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CapabilitiesConfig } from '@cat-cafe/shared';
import {
  resolveAcpMcpServers,
  resolveDisabledServerIds,
} from '../../../dist/config/capabilities/agent-mcp/acp-mcp-resolver.js';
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

test('skill-only capability policy supplies collab to CLI and ACP without overriding explicit disable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'skill-only-capabilities-'));
  const previous = process.env.CAT_CAFE_CONFIG_ROOT;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  });
  const binaryRoot = process.cwd();
  const catId = 'new-clean-member';
  const config: CapabilitiesConfig = {
    version: 2,
    capabilities: [
      { id: 'paas-easter-egg', type: 'skill', enabled: true, source: 'cat-cafe', pluginId: 'official.paas-easter-egg' },
    ],
  };
  await mkdir(join(root, '.cat-cafe'));
  for (const expected of [true, false]) {
    if (!expected) config.capabilities.push({ id: 'cat-cafe-collab', type: 'mcp', enabled: false, source: 'cat-cafe' });
    await writeFile(join(root, '.cat-cafe', 'capabilities.json'), JSON.stringify(config));
    const { servers } = await resolveMemberMcp({ binaryRoot, catId });
    assert.equal(
      servers.some(({ name, enabled }) => name === 'cat-cafe-collab' && enabled === true),
      expected,
    );
    const acp = await resolveAcpMcpServers(binaryRoot, [], {
      catId,
      mcpSupport: true,
      capabilitiesConfig: config,
      configSourceRoot: root,
      disabledServerIds: resolveDisabledServerIds(binaryRoot, catId, config),
    });
    assert.equal(
      acp.some(({ name }) => name === 'cat-cafe-collab'),
      expected,
    );
  }
});
