import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lendAgentWorkspaceConfig } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-workspace-config-lease.js';

const FILE = 'mcp.json';

async function workspace(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'agent-workspace-lease-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function lockPath(root: string) {
  return join(root, '.clowder-mcp.lock');
}

test('identical renders share one same-process lease and restore the original once', async (t) => {
  const root = await workspace(t);
  const target = join(root, FILE);
  await writeFile(target, '{"owner":"user"}\n');

  const first = await lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{}}\n');
  const second = await lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{}}\n');
  assert.equal(await readFile(target, 'utf8'), '{"mcpServers":{}}\n');

  await first();
  assert.equal(await readFile(target, 'utf8'), '{"mcpServers":{}}\n', 'a joined hold keeps the render');
  await second();
  assert.equal(await readFile(target, 'utf8'), '{"owner":"user"}\n', 'the last release restores the original');
  await assert.rejects(stat(lockPath(root)), { code: 'ENOENT' });
});

test('different renders wait for the active lease instead of failing with EEXIST', async (t) => {
  const root = await workspace(t);
  const target = join(root, FILE);
  await writeFile(target, '{"owner":"user"}\n');

  const first = await lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{"first":{}}}\n');
  let settled = false;
  const secondPending = lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{"second":{}}}\n').then((release) => {
    settled = true;
    return release;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'a different render must not replace the live config');
  assert.equal(await readFile(target, 'utf8'), '{"mcpServers":{"first":{}}}\n');

  await first();
  const second = await secondPending;
  assert.equal(settled, true);
  assert.equal(await readFile(target, 'utf8'), '{"mcpServers":{"second":{}}}\n');
  await second();
  assert.equal(await readFile(target, 'utf8'), '{"owner":"user"}\n');
});

test('AbortSignal cancels a queued render without touching the active lease', async (t) => {
  const root = await workspace(t);
  const target = join(root, FILE);
  await writeFile(target, '{"owner":"user"}\n');

  const active = await lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{"active":{}}}\n');
  const abort = new AbortController();
  const queued = lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{"queued":{}}}\n', abort.signal);
  abort.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.equal(await readFile(target, 'utf8'), '{"mcpServers":{"active":{}}}\n');

  await active();
  assert.equal(await readFile(target, 'utf8'), '{"owner":"user"}\n');
});

test('a foreign lock is still fail-closed and is never adopted', async (t) => {
  const root = await workspace(t);
  const target = join(root, FILE);
  await writeFile(target, '{"owner":"user"}\n');
  await writeFile(lockPath(root), JSON.stringify({ pid: process.pid + 1, file: target }));

  await assert.rejects(
    lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{}}\n'),
    /workspace configuration is in use or requires recovery/,
  );
  assert.equal(await readFile(target, 'utf8'), '{"owner":"user"}\n');
  await rm(lockPath(root), { force: true });
});

test('an external edit during the last release is preserved and fails recovery', async (t) => {
  const root = await workspace(t);
  const target = join(root, FILE);
  await writeFile(target, '{"owner":"user"}\n');

  const release = await lendAgentWorkspaceConfig(root, FILE, '{"mcpServers":{}}\n');
  await writeFile(target, '{"external":true}\n');
  await assert.rejects(release(), /changed and requires recovery/);
  assert.equal(await readFile(target, 'utf8'), '{"external":true}\n');
  await rm(lockPath(root), { force: true });
});
