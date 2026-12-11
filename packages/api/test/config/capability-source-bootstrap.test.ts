import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveMemberMcp } from '../../src/config/capabilities/agent-mcp/resolved-member-mcp.js';
import {
  assertMappedCapabilitySource,
  ensureDeclaredCapabilitySource,
  resolveInvokeCapabilityRoot,
} from '../../src/config/capabilities/invoke-capability-root.js';
import { readCapabilitiesConfig } from '../../src/config/capabilities/capability-orchestrator.js';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'capability-source-bootstrap-'));
  const workspace = await mkdtemp(join(tmpdir(), 'capability-source-workspace-'));
  const previous = process.env.CAT_CAFE_CONFIG_ROOT;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previous;
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });
  return { root, workspace, file: join(root, '.cat-cafe', 'capabilities.json') };
}

test('a declared root with no registry is initialized idempotently before invoke-time resolution', async (t) => {
  const { root, workspace, file } = await fixture(t);
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  assert.equal(existsSync(file), false);

  // The execution path resolves its capability source without visiting Settings.
  const plan = await resolveMemberMcp({
    binaryRoot: process.cwd(),
    catId: 'fresh-member',
    workingDirectory: workspace,
  });
  assert.equal(existsSync(file), true, 'invoke-time resolution seeds the declared registry');
  assert.equal(plan.resolved, true);
  assert.ok(plan.servers.some(({ name }) => name === 'cat-cafe-collab'));
  assert.doesNotThrow(() => assertMappedCapabilitySource(plan.resolved, process.cwd(), root));

  const config = await readCapabilitiesConfig(root);
  assert.equal(config?.version, 2);
  assert.equal(config?.capabilities.length, 5);
  assert.equal(await ensureDeclaredCapabilitySource(root, process.cwd(), process.env), 'present');
  assert.equal((await resolveInvokeCapabilityRoot(process.cwd())), root);
});

test('a corrupt declared registry fails closed and is never overwritten', async (t) => {
  const { root, workspace, file } = await fixture(t);
  await mkdir(join(root, '.cat-cafe'), { recursive: true });
  const bytes = '{ "version": 2, "capabilities": [';
  await writeFile(file, bytes);
  process.env.CAT_CAFE_CONFIG_ROOT = root;

  assert.equal(await ensureDeclaredCapabilitySource(root, process.cwd(), process.env), 'unreadable');
  assert.equal(await readFile(file, 'utf8'), bytes, 'corrupt bytes stay untouched');
  await assert.rejects(
    () => resolveMemberMcp({ binaryRoot: process.cwd(), catId: 'fresh-member', workingDirectory: workspace }),
    /Persistent capabilities source is missing or unreadable/,
  );
  assert.equal(await readFile(file, 'utf8'), bytes);
});

test('an unreadable non-file source is preserved rather than replaced', async (t) => {
  const { root } = await fixture(t);
  await mkdir(join(root, '.cat-cafe', 'capabilities.json'), { recursive: true });
  process.env.CAT_CAFE_CONFIG_ROOT = root;

  assert.equal(await ensureDeclaredCapabilitySource(root, process.cwd(), process.env), 'unreadable');
  assert.equal((await stat(join(root, '.cat-cafe', 'capabilities.json'))).isDirectory(), true);
});
