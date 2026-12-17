import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { listWorkspaceRootEntries, registerWorktrees } from '../src/domains/workspace/workspace-security.js';
import { workspaceRoutes } from '../src/routes/workspace.js';

const app = Fastify();
let root: string;
let externalParent: string;
let externalRoot: string;
let foreignExternalRoot: string;
let nestedGitBase: string;
let nestedParentRepo: string;
let nestedParentSha: string;
let nestedProjectRoot: string;
let nestedSiblingWorktree: string;
let gitRootRepo: string;
let gitRootSha: string;
let gitRootSiblingWorktree: string;
let brokenGitBase: string;
let brokenGitRoot: string;
let brokenGitSubdir: string;
let batchHealthyExternalRoot: string;

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'chat-references-'));
  await writeFile(join(root, '报告.md'), '# Hello');
  await writeFile(join(root, '.env.local'), 'private');
  await mkdir(join(root, 'secrets'));
  await writeFile(join(root, 'secrets', 'hidden.txt'), 'secret-inside-registered');
  await symlink(join(root, '.env.local'), join(root, 'looks-public.md'));
  registerWorktrees([{ id: 'chat-reference-fixture', root, branch: 'test', head: '' }]);

  externalParent = await mkdtemp(join(tmpdir(), 'chat-references-external-'));
  externalRoot = join(externalParent, 'external-project');
  foreignExternalRoot = join(externalParent, 'foreign-project');
  await mkdir(join(externalRoot, 'docs'), { recursive: true });
  await mkdir(join(externalRoot, 'secrets'), { recursive: true });
  await mkdir(foreignExternalRoot, { recursive: true });
  await writeFile(join(externalParent, 'outside.md'), 'outside-secret');
  await writeFile(join(externalRoot, 'docs', 'report notes.md'), 'line1\nline2\nline3\nline4\nline5\nline6\nline7\n');
  await writeFile(join(externalRoot, 'docs', '中文计划.md'), '# 计划');
  await writeFile(join(externalRoot, '.env.local'), 'external-private');
  await writeFile(join(externalRoot, 'secrets', 'token.txt'), 'external-secret');
  await symlink(join(externalParent, 'outside.md'), join(externalRoot, 'escape.md'));
  await writeFile(join(foreignExternalRoot, 'private.md'), 'foreign-only');

  nestedGitBase = await mkdtemp(join(tmpdir(), 'chat-references-nested-git-'));
  nestedParentRepo = join(nestedGitBase, 'parent-repo');
  nestedProjectRoot = join(nestedParentRepo, 'packages', 'subapp');
  nestedSiblingWorktree = join(nestedGitBase, 'sibling-worktree');
  await mkdir(nestedProjectRoot, { recursive: true });
  runGit(nestedParentRepo, 'init', '-q', '-b', 'main');
  runGit(nestedParentRepo, 'config', 'user.name', 'Fixture');
  runGit(nestedParentRepo, 'config', 'user.email', 'fixture@invalid.test');
  runGit(nestedParentRepo, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(nestedParentRepo, 'parent-only.md'), 'parent-repo-secret\n');
  await writeFile(join(nestedProjectRoot, 'guide.md'), 'subapp-line1\nsubapp-line2\n');
  runGit(nestedParentRepo, 'add', '.');
  runGit(nestedParentRepo, 'commit', '-qm', 'Initial nested fixture');
  nestedParentSha = runGit(nestedParentRepo, 'rev-parse', 'HEAD');
  runGit(nestedParentRepo, 'worktree', 'add', '-q', '-b', 'sibling', nestedSiblingWorktree);
  await writeFile(join(nestedSiblingWorktree, 'sibling-only.md'), 'sibling-worktree-secret\n');

  gitRootRepo = join(nestedGitBase, 'root-repo');
  gitRootSiblingWorktree = join(nestedGitBase, 'root-repo-sibling');
  await mkdir(gitRootRepo, { recursive: true });
  runGit(gitRootRepo, 'init', '-q', '-b', 'main');
  runGit(gitRootRepo, 'config', 'user.name', 'Fixture');
  runGit(gitRootRepo, 'config', 'user.email', 'fixture@invalid.test');
  runGit(gitRootRepo, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(gitRootRepo, 'root-doc.md'), 'root-repo-line1\n');
  runGit(gitRootRepo, 'add', '.');
  runGit(gitRootRepo, 'commit', '-qm', 'Initial root repo');
  gitRootSha = runGit(gitRootRepo, 'rev-parse', 'HEAD');
  runGit(gitRootRepo, 'worktree', 'add', '-q', '-b', 'sibling', gitRootSiblingWorktree);
  await writeFile(join(gitRootSiblingWorktree, 'root-sibling.md'), 'root-sibling-secret\n');

  brokenGitBase = await mkdtemp(join(tmpdir(), 'chat-references-broken-git-'));
  brokenGitRoot = join(brokenGitBase, 'corrupt-repo');
  await mkdir(brokenGitRoot, { recursive: true });
  await writeFile(join(brokenGitRoot, '.git'), 'gitdir: ./missing-git-dir\n');
  await writeFile(join(brokenGitRoot, 'notes.md'), 'broken-repo-note\n');

  const brokenGitParent = join(brokenGitBase, 'corrupt-parent');
  brokenGitSubdir = join(brokenGitParent, 'subproject');
  await mkdir(brokenGitSubdir, { recursive: true });
  await mkdir(join(brokenGitParent, '.git'));
  await writeFile(join(brokenGitSubdir, 'subnote.md'), 'broken-subdir-note\n');

  batchHealthyExternalRoot = join(brokenGitBase, 'healthy-external');
  await mkdir(batchHealthyExternalRoot, { recursive: true });
  await writeFile(join(batchHealthyExternalRoot, 'ok.md'), 'healthy-line1\nhealthy-line2\n');

  const threadMap: Record<string, { id: string; createdBy: string; projectPath: string }> = {
    thread_fixture: { id: 'thread_fixture', createdBy: 'owner', projectPath: root },
    thread_external: { id: 'thread_external', createdBy: 'owner', projectPath: externalRoot },
    thread_foreign_external: {
      id: 'thread_foreign_external',
      createdBy: 'other-owner',
      projectPath: foreignExternalRoot,
    },
    thread_disk_root: { id: 'thread_disk_root', createdBy: 'owner', projectPath: '/' },
    thread_denied_subdir: { id: 'thread_denied_subdir', createdBy: 'owner', projectPath: join(root, 'secrets') },
    thread_nested_git: { id: 'thread_nested_git', createdBy: 'owner', projectPath: nestedProjectRoot },
    thread_git_root_with_sibling: {
      id: 'thread_git_root_with_sibling',
      createdBy: 'owner',
      projectPath: gitRootRepo,
    },
    thread_broken_git: { id: 'thread_broken_git', createdBy: 'owner', projectPath: brokenGitRoot },
    thread_broken_git_subdir: { id: 'thread_broken_git_subdir', createdBy: 'owner', projectPath: brokenGitSubdir },
    thread_batch_healthy_external: {
      id: 'thread_batch_healthy_external',
      createdBy: 'owner',
      projectPath: batchHealthyExternalRoot,
    },
  };
  await app.register(workspaceRoutes, {
    threadStore: {
      get: (id) => (threadMap[id] ?? null) as never,
      list: () => [],
    },
  });
  await app.ready();
});

it('does not expose unregistered, denied, traversal, or symlink targets', async () => {
  const references = ['/etc/passwd', '../escape.md', '.env.local', 'looks-public.md', '/tmp/not-registered.md'];
  const result = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: { groups: [{ threadId: 'thread_fixture', references }] },
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(
    result.json().groups[0].results.map((value: { target: unknown }) => value.target),
    references.map(() => null),
  );
  assert.doesNotMatch(result.body, /private|byteLength|absolutePath/);
});
it('binds project discovery to the authenticated conversation owner', async () => {
  for (const headers of [{}, { 'x-cat-cafe-user': 'other-owner' }]) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/workspace/chat-references',
      headers,
      payload: { groups: [{ threadId: 'thread_fixture', references: ['报告.md'] }] },
    });
    if (!Object.keys(headers).length) assert.equal(response.statusCode, 401);
    else {
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().groups[0].results[0].target, null);
    }
  }
});
it('bounds batches and refuses a caller-supplied project root', async () => {
  for (const payload of [
    { groups: [] },
    { groups: [{ threadId: 'thread_fixture', references: Array(65).fill('a.md') }] },
    { groups: [{ threadId: 'thread_fixture', references: ['a.md'], projectPath: '/etc' }] },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/workspace/chat-references',
      headers: { 'x-cat-cafe-user': 'owner' },
      payload,
    });
    assert.equal(response.statusCode, 400);
  }
});
it('refuses desktop commands without an explicit local human and never accepts action-body paths', async () => {
  const url = '/api/workspace/file/actions/open?worktreeId=chat-reference-fixture&path=%E6%8A%A5%E5%91%8A.md';
  assert.ok((await app.inject({ method: 'POST', url })).statusCode >= 400);
  const response = await app.inject({
    method: 'POST',
    url,
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: { path: '/etc/passwd' },
  });
  assert.ok(response.statusCode >= 400);
});
it('does not execute git arguments or read a foreign owner commit', async () => {
  const bad = await app.inject({
    method: 'GET',
    url: '/api/workspace/chat-commit-changes?worktreeId=chat-reference-fixture&threadId=thread_fixture&sha=--help',
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(bad.statusCode, 400);
  const foreign = await app.inject({
    method: 'GET',
    url: `/api/workspace/chat-commit-changes?worktreeId=chat-reference-fixture&threadId=thread_fixture&sha=${'a'.repeat(40)}`,
    headers: { 'x-cat-cafe-user': 'other-owner' },
  });
  assert.equal(foreign.statusCode, 403);
});
after(async () => {
  await app.close();
  await rm(root, { recursive: true, force: true });
  await rm(externalParent, { recursive: true, force: true });
  await rm(nestedGitBase, { recursive: true, force: true });
  await rm(brokenGitBase, { recursive: true, force: true });
});

it('resolves paths in one owner-bound batch, preserving real line and missing-file truth', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: { groups: [{ threadId: 'thread_fixture', references: ['报告.md:2', './old.md'] }] },
  });
  assert.equal(response.statusCode, 200);
  const [group] = response.json().groups;
  assert.equal(group.results[0].target.kind, 'file');
  assert.equal(group.results[0].target.path, '报告.md');
  assert.equal(group.results[0].target.line, 2);
  assert.equal(group.results[0].target.size, 7);
  assert.equal(group.results[1].target.kind, 'missing');
});
it('keeps the authorized absolute path on an opened file for the existing Workspace menu', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/api/workspace/file?worktreeId=chat-reference-fixture&path=%E6%8A%A5%E5%91%8A.md',
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().absolutePath, join(root, '报告.md'));
  assert.equal(await realpath(response.json().absolutePath), await realpath(join(root, '报告.md')));
});

it('recognizes an existing extensionless file and a bare directory without turning unrelated code into missing files', async () => {
  await writeFile(join(root, 'README'), 'Extensionless');
  await mkdir(join(root, 'docs'));
  const response = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: { groups: [{ threadId: 'thread_fixture', references: ['README', 'not-a-file-or-command', 'docs/'] }] },
  });
  assert.equal(response.json().groups[0].results[0].target?.kind, 'file');
  assert.equal(response.json().groups[0].results[1].target, null);
  assert.equal(response.json().groups[0].results[2].target?.entryType, 'directory');
});

it('rejects invocation, callback and agent-key desktop reveal before validating input or launching an application', async () => {
  for (const url of [
    '/api/workspace/reveal-project',
    '/api/workspace/file/actions/reveal?worktreeId=chat-reference-fixture&path=.',
  ]) {
    for (const credential of ['x-invocation-id', 'x-callback-token', 'x-agent-key-secret']) {
      const result = await app.inject({
        method: 'POST',
        url,
        headers: { 'x-cat-cafe-user': 'owner', [credential]: 'agent-probe' },
        payload: {},
      });
      assert.equal(result.statusCode, 403, `${url} ${credential}`);
      assert.equal(result.json().error, 'local_human_required');
    }
  }
});

it('discovers an external owner project root on cold start for file:// and relative links while preserving all security boundaries', async () => {
  const encodedPath = join(externalRoot, 'docs', 'report notes.md').replaceAll(' ', '%20');
  const fileUrl = `file://${encodedPath}#L7-L9`;
  const normalizedPath = `${join(externalRoot, 'docs', 'report notes.md')}:7`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        {
          threadId: 'thread_external',
          references: [
            fileUrl,
            normalizedPath,
            'docs/中文计划.md:1',
            '.env.local',
            'secrets/token.txt',
            '../outside.md',
            join(externalParent, 'outside.md'),
            'escape.md',
            'file://remote.example/share/report.md',
            `file://${encodedPath}?query=1`,
          ],
        },
      ],
    },
  });
  assert.equal(response.statusCode, 200);
  const results = response.json().groups[0].results;

  assert.equal(results[0].target?.kind, 'file');
  assert.equal(results[0].target?.path, 'docs/report notes.md');
  assert.equal(results[0].target?.line, 7);
  assert.equal(results[1].target?.kind, 'file');
  assert.equal(results[1].target?.path, 'docs/report notes.md');
  assert.equal(results[1].target?.line, 7);
  assert.equal(results[2].target?.kind, 'file');
  assert.equal(results[2].target?.path, 'docs/中文计划.md');
  assert.equal(results[2].target?.line, 1);

  for (let i = 3; i < results.length; i++) {
    assert.equal(results[i].target, null, `expected rejected reference at index ${i}`);
  }

  // Opening the resolved file immediately via /api/workspace/file succeeds without calling /api/workspace/worktrees first.
  const openFile = await app.inject({
    method: 'GET',
    url: `/api/workspace/file?${new URLSearchParams({
      worktreeId: results[0].target.worktreeId,
      path: results[0].target.path,
    })}`,
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(openFile.statusCode, 200, openFile.body);
  assert.match(openFile.json().content, /line7/);
});

it('refuses cold-start discovery for foreign owners, disk roots, and denied subdirectories under registered roots', async () => {
  const foreignRes = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        { threadId: 'thread_foreign_external', references: ['private.md', join(foreignExternalRoot, 'private.md')] },
      ],
    },
  });
  assert.equal(foreignRes.statusCode, 200);
  assert.deepEqual(
    foreignRes.json().groups[0].results.map((r: { target: unknown }) => r.target),
    [null, null],
  );

  // Confirm the foreign project root was not registered by the unauthorized probe.
  const probeForeign = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [{ threadId: 'thread_external', references: [join(foreignExternalRoot, 'private.md')] }],
    },
  });
  assert.equal(probeForeign.statusCode, 200);
  assert.equal(probeForeign.json().groups[0].results[0].target, null);

  const deniedRes = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        { threadId: 'thread_disk_root', references: ['/etc/hosts', 'etc/hosts'] },
        { threadId: 'thread_denied_subdir', references: ['hidden.txt', join(root, 'secrets', 'hidden.txt')] },
      ],
    },
  });
  assert.equal(deniedRes.statusCode, 200);
  assert.deepEqual(
    deniedRes.json().groups[0].results.map((r: { target: unknown }) => r.target),
    [null, null],
  );
  assert.deepEqual(
    deniedRes.json().groups[1].results.map((r: { target: unknown }) => r.target),
    [null, null],
  );
});

it('restricts cold-start discovery to the confirmed project root without auto-registering parent or sibling git worktrees', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        {
          threadId: 'thread_nested_git',
          references: [
            'guide.md:2',
            `${pathToFileURL(join(nestedProjectRoot, 'guide.md')).href}#L2`,
            '../../parent-only.md',
            join(nestedParentRepo, 'parent-only.md'),
            join(nestedSiblingWorktree, 'sibling-only.md'),
            nestedParentSha.slice(0, 10),
          ],
        },
      ],
    },
  });
  assert.equal(response.statusCode, 200);
  const results = response.json().groups[0].results;

  assert.equal(results[0].target?.kind, 'file');
  assert.equal(results[0].target?.path, 'guide.md');
  assert.equal(results[0].target?.line, 2);
  assert.equal(results[1].target?.kind, 'file');
  assert.equal(results[1].target?.path, 'guide.md');
  assert.equal(results[1].target?.line, 2);
  assert.equal(results[2].target, null);
  assert.equal(results[3].target, null);
  assert.equal(results[4].target, null);
  assert.equal(results[5].target, null);

  // Resolved file inside the confirmed nested project root opens cleanly.
  const openNested = await app.inject({
    method: 'GET',
    url: `/api/workspace/file?${new URLSearchParams({
      worktreeId: results[0].target.worktreeId,
      path: results[0].target.path,
    })}`,
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(openNested.statusCode, 200, openNested.body);
  assert.match(openNested.json().content, /subapp-line2/);

  const registeredRootsAfterNested = new Set(
    await Promise.all((await listWorkspaceRootEntries()).map((entry) => realpath(entry.root).catch(() => entry.root))),
  );
  assert.ok(registeredRootsAfterNested.has(await realpath(nestedProjectRoot)));
  assert.equal(
    registeredRootsAfterNested.has(await realpath(nestedParentRepo)),
    false,
    'parent git checkout must not be auto-registered during cold-start discovery',
  );
  assert.equal(
    registeredRootsAfterNested.has(await realpath(nestedSiblingWorktree)),
    false,
    'sibling git worktree must not be auto-registered during cold-start discovery',
  );

  // Subsequent batch from another thread still cannot access parent or sibling worktrees.
  const probeParentAndSibling = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        {
          threadId: 'thread_fixture',
          references: [join(nestedParentRepo, 'parent-only.md'), join(nestedSiblingWorktree, 'sibling-only.md')],
        },
      ],
    },
  });
  assert.equal(probeParentAndSibling.statusCode, 200);
  assert.deepEqual(
    probeParentAndSibling.json().groups[0].results.map((r: { target: unknown }) => r.target),
    [null, null],
  );

  // Binding directly to a Git repo root still registers only that confirmed root, not sibling worktrees.
  const rootRepoRes = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        {
          threadId: 'thread_git_root_with_sibling',
          references: ['root-doc.md:1', join(gitRootSiblingWorktree, 'root-sibling.md'), gitRootSha.slice(0, 10)],
        },
      ],
    },
  });
  assert.equal(rootRepoRes.statusCode, 200);
  const rootRepoResults = rootRepoRes.json().groups[0].results;
  assert.equal(rootRepoResults[0].target?.kind, 'file');
  assert.equal(rootRepoResults[0].target?.path, 'root-doc.md');
  assert.equal(rootRepoResults[0].target?.line, 1);
  assert.equal(rootRepoResults[1].target, null);
  assert.equal(rootRepoResults[2].target?.kind, 'commit');
  assert.equal(rootRepoResults[2].target?.sha, gitRootSha);

  const registeredRootsAfterGitRoot = new Set(
    await Promise.all((await listWorkspaceRootEntries()).map((entry) => realpath(entry.root).catch(() => entry.root))),
  );
  assert.ok(registeredRootsAfterGitRoot.has(await realpath(gitRootRepo)));
  assert.equal(
    registeredRootsAfterGitRoot.has(await realpath(gitRootSiblingWorktree)),
    false,
    'sibling worktree of a cold-started git repo root must not be auto-registered',
  );

  // Explicit open flow (/api/workspace/worktrees?repoRoot=...) still discovers sibling worktrees on demand.
  const explicitOpen = await app.inject({
    method: 'GET',
    url: `/api/workspace/worktrees?${new URLSearchParams({ repoRoot: gitRootRepo })}`,
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(explicitOpen.statusCode, 200, explicitOpen.body);
  const explicitRoots = new Set(
    await Promise.all(
      explicitOpen.json().worktrees.map((entry: { root: string }) => realpath(entry.root).catch(() => entry.root)),
    ),
  );
  assert.ok(explicitRoots.has(await realpath(gitRootRepo)));
  assert.ok(explicitRoots.has(await realpath(gitRootSiblingWorktree)));
});

it('isolates cold-start git discovery failures to the failing thread without dropping other threads in the same batch', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        {
          threadId: 'thread_broken_git',
          references: [
            'notes.md',
            join(brokenGitRoot, 'notes.md'),
            `${pathToFileURL(join(brokenGitRoot, 'notes.md')).href}#L1`,
          ],
        },
        {
          threadId: 'thread_broken_git_subdir',
          references: ['subnote.md', join(brokenGitSubdir, 'subnote.md')],
        },
        {
          threadId: 'thread_fixture',
          references: ['报告.md:1'],
        },
        {
          threadId: 'thread_batch_healthy_external',
          references: ['ok.md:2', join(batchHealthyExternalRoot, 'ok.md')],
        },
      ],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  const [brokenGroup, brokenSubdirGroup, fixtureGroup, healthyExternalGroup] = response.json().groups;

  assert.deepEqual(
    brokenGroup.results.map((r: { target: unknown }) => r.target),
    [null, null, null],
  );
  assert.deepEqual(
    brokenSubdirGroup.results.map((r: { target: unknown }) => r.target),
    [null, null],
  );

  assert.equal(fixtureGroup.results[0].target?.kind, 'file');
  assert.equal(fixtureGroup.results[0].target?.path, '报告.md');
  assert.equal(fixtureGroup.results[0].target?.line, 1);

  assert.equal(healthyExternalGroup.results[0].target?.kind, 'file');
  assert.equal(healthyExternalGroup.results[0].target?.path, 'ok.md');
  assert.equal(healthyExternalGroup.results[0].target?.line, 2);
  assert.equal(healthyExternalGroup.results[1].target?.kind, 'file');
  assert.equal(healthyExternalGroup.results[1].target?.path, 'ok.md');

  const registeredRoots = new Set(
    await Promise.all((await listWorkspaceRootEntries()).map((entry) => realpath(entry.root).catch(() => entry.root))),
  );
  assert.equal(
    registeredRoots.has(await realpath(brokenGitRoot)),
    false,
    'failing git project must not be auto-registered',
  );
  assert.equal(
    registeredRoots.has(await realpath(brokenGitSubdir)),
    false,
    'subdirectory under failing git marker must not be auto-registered',
  );
  assert.ok(registeredRoots.has(await realpath(batchHealthyExternalRoot)));

  // Confirm failed discovery preserved access restrictions on subsequent batches.
  const followUpProbe = await app.inject({
    method: 'POST',
    url: '/api/workspace/chat-references',
    headers: { 'x-cat-cafe-user': 'owner' },
    payload: {
      groups: [
        {
          threadId: 'thread_fixture',
          references: [join(brokenGitRoot, 'notes.md'), join(brokenGitSubdir, 'subnote.md')],
        },
      ],
    },
  });
  assert.equal(followUpProbe.statusCode, 200);
  assert.deepEqual(
    followUpProbe.json().groups[0].results.map((r: { target: unknown }) => r.target),
    [null, null],
  );
});
