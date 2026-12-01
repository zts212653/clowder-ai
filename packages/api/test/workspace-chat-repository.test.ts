import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerWorktrees } from '../src/domains/workspace/workspace-security.js';
import { registerWorkspaceChatReferences } from '../src/routes/workspace-chat-references.js';

test('chat repository context uses the authenticated thread project and the canonical Git origin', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'artifact-repository-'));
  const root = await realpath(directory);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
  registerWorktrees([{ id: 'artifact-context-fixture', root, branch: '', head: '' }]);
  const app = Fastify();
  registerWorkspaceChatReferences(app, (req) => (req.headers['x-cat-cafe-user'] as string) || null, {
    get: (id) =>
      id === 'owned'
        ? ({ createdBy: 'owner', projectPath: root } as never)
        : id === 'unbound'
          ? ({ createdBy: 'owner', projectPath: null } as never)
          : null,
  });
  try {
    const read = (query = 'threadId=owned', headers = { 'x-cat-cafe-user': 'owner' }) =>
      app.inject({ method: 'GET', url: '/api/workspace/chat-repository?' + query, headers });
    const response = await read();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { repository: 'acme/app' });
    assert.equal((await read('threadId=owned', {} as never)).statusCode, 401);
    assert.equal((await read('threadId=owned', { 'x-cat-cafe-user': 'other' })).statusCode, 404);
    assert.equal((await read('threadId=missing')).statusCode, 404);
    assert.deepEqual((await read('threadId=unbound')).json(), { repository: null });
    assert.equal((await read('threadId=' + 'a'.repeat(201))).statusCode, 400);
    assert.equal((await read('threadId=owned&projectPath=/etc')).statusCode, 400);
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: '/api/workspace/chat-repository?threadId=owned',
          headers: { 'x-cat-cafe-user': 'owner', 'x-callback-token': 'not-a-human' },
        })
      ).statusCode,
      401,
    );
    git('remote', 'set-url', 'origin', 'https://example.com/acme/app.git');
    assert.deepEqual((await read()).json(), { repository: null });
    git('remote', 'remove', 'origin');
    assert.deepEqual((await read()).json(), { repository: null });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
