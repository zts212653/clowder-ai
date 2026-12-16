import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { resolveDefaultThreadWorkspace } from '../src/domains/cats/services/agents/invocation/default-thread-workspace.js';
import { registerWorktrees } from '../src/domains/workspace/workspace-security.js';
import { durableIdForCanonicalRoot } from '../src/domains/workspace/workspace-worktree-identity.js';
import { workspaceRoutes } from '../src/routes/workspace.js';

/**
 * P25: the Web workbench sends the worktree id it received from GET /api/workspace/worktrees.
 * When the host's default project is a directory that Git does not enumerate, that listing
 * invents the deterministic `default_<sha256(root)>` id and registers it (workspace.ts:393-409).
 * The file reader accepted it through the mutable registry while content readers (HTML preview,
 * video) resolved only the configured inventory and answered 403 `html_preview_unavailable`.
 *
 * The listing route itself is not driven here because its Git enumeration is not what the fix
 * changes; this fixture replays the exact default-entry shape and registration that route performs.
 */
test('the default project listing id opens HTML previews and still denies everything outside it', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'html-preview-default-root-')));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'html-preview-outside-')));
  const previousWorkspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT;
  const previousLinkedRoots = process.env.WORKSPACE_LINKED_ROOTS;
  const previousDataDir = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_WORKSPACE_ROOT = root;
  process.env.WORKSPACE_LINKED_ROOTS = '';
  process.env.CAT_CAFE_DATA_DIR = join(root, 'state');
  const app = Fastify();
  const headers = { 'x-cat-cafe-user': 'operator' };
  const prepare = (payload: Record<string, unknown>, requestHeaders: Record<string, string> = headers) =>
    app.inject({ method: 'POST', url: '/api/workspace/html-preview', headers: requestHeaders, payload });
  const readFile = (worktreeId: string, path: string) =>
    app.inject({
      method: 'GET',
      url: `/api/workspace/file?${new URLSearchParams({ worktreeId, path })}`,
      headers,
    });
  try {
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(join(root, 'pages/index.html'), '<h1>Default workspace</h1>');
    await writeFile(join(root, 'pages/style.css'), 'h1 { color: green }');
    await writeFile(join(root, 'pages/notes.txt'), 'not a page');
    await writeFile(join(root, '.env.html'), 'private fixture');
    await writeFile(join(outside, 'outside.html'), '<h1>Outside</h1>');
    await app.register(workspaceRoutes);

    // The default project has no Git spelling here, so the listing owns the exact id the Web caller uses.
    const defaultWorkspace = await resolveDefaultThreadWorkspace();
    assert.equal(defaultWorkspace.ok, true);
    const defaultRoot = await realpath(defaultWorkspace.ok ? defaultWorkspace.path : root);
    assert.equal(defaultRoot, root);
    const defaultEntry = {
      id: `default_${createHash('sha256').update(defaultRoot).digest('hex')}`,
      root: defaultRoot,
      branch: 'exported',
      head: 'nogit',
      rootIdentity: durableIdForCanonicalRoot(defaultRoot),
      legacyAliases: ['default'],
    };
    registerWorktrees([defaultEntry]);

    // The reported asymmetry: the file reader accepts the listed id...
    const file = await readFile(defaultEntry.id, 'pages/index.html');
    assert.equal(file.statusCode, 200, file.body);
    assert.match(file.json().content, /Default workspace/);

    // ...and every content-reader coordinate for that same authorized root must resolve to it:
    // the listing id the Web caller sends, the legacy 'default' label, and the durable identity.
    for (const worktreeId of [defaultEntry.id, 'default', durableIdForCanonicalRoot(root)]) {
      const opened = await prepare({ worktreeId, path: 'pages/index.html' });
      assert.equal(opened.statusCode, 200, `${worktreeId}: ${opened.body}`);
      const grantId = opened.json().id;
      const asset = await app.inject(`/api/workspace/html-preview/${grantId}/style.css`);
      assert.equal(asset.statusCode, 200, `${worktreeId} asset: ${asset.body}`);
      await app.inject({ method: 'DELETE', url: `/api/workspace/html-preview/${grantId}`, headers });
    }
    // The workbench preview always asks for a framed named document.
    const document = await prepare(
      { worktreeId: defaultEntry.id, path: 'pages/index.html', document: true },
      { ...headers, host: 'localhost:3203' },
    );
    assert.equal(document.statusCode, 200, document.body);
    assert.equal(document.json().assetPath, `/api/workspace/html-preview/${document.json().id}/document.html`);
    const frame = await app.inject({
      url: document.json().assetPath,
      headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(frame.statusCode, 200, frame.body);
    assert.match(frame.body, /Default workspace/);

    // Access is still only to that exact realpath root.
    for (const path of [
      '../outside.html',
      'pages/../../outside.html',
      join(outside, 'outside.html'),
      'pages/notes.txt',
      '.env.html',
    ]) {
      const denied = await prepare({ worktreeId: defaultEntry.id, path });
      assert.equal(denied.statusCode, 403, `${path}: ${denied.body}`);
    }
    // An id that no authorized inventory represents gains nothing, even one shaped like the listing id.
    for (const worktreeId of [
      'not-authorized-workspace',
      `default_${createHash('sha256').update(outside).digest('hex')}`,
    ]) {
      const denied = await prepare({ worktreeId, path: 'outside.html' });
      assert.equal(denied.statusCode, 403, `${worktreeId}: ${denied.body}`);
    }
  } finally {
    await app.close();
    if (previousWorkspaceRoot === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = previousWorkspaceRoot;
    if (previousLinkedRoots === undefined) delete process.env.WORKSPACE_LINKED_ROOTS;
    else process.env.WORKSPACE_LINKED_ROOTS = previousLinkedRoots;
    if (previousDataDir === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previousDataDir;
    await Promise.all([root, outside].map((path) => rm(path, { recursive: true, force: true })));
  }
});
