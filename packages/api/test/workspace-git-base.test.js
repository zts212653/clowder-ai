import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerWorktrees } from '../dist/domains/workspace/workspace-security.js';
import { workspaceGitRoutes } from '../dist/routes/workspace-git.js';
import { asLocalOwner } from './helpers/workspace-owner.js';

for (const branch of ['main', 'master', 'next', 'topic']) {
  test(`health identifies the base for a repository initialized on ${branch}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-health-base-'));
    const git = (...args) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const app = asLocalOwner(Fastify());
    try {
      git('init', '-b', branch);
      writeFileSync(join(root, 'note.md'), 'test\n');
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');
      git('branch', 'merged-topic');
      registerWorktrees([{ id: 'health-base', root, branch, head: 'fixture' }]);
      await app.register(workspaceGitRoutes);
      const response = await app.inject('/api/workspace/git-health?worktreeId=health-base');
      if (branch === 'topic') {
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().code, 'git_base_unavailable');
        assert.equal((await app.inject('/api/workspace/git-status?worktreeId=health-base')).statusCode, 200);
      } else {
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().staleBranches.find((entry) => entry.name === 'merged-topic').mergedInto, branch);
        assert.ok(!response.json().staleBranches.some((entry) => entry.name === branch));
      }
      // A remote default can name a nonstandard release branch, with no local main.
      git('update-ref', 'refs/remotes/origin/release', 'HEAD');
      git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release');
      git('branch', 'release');
      const remote = await app.inject('/api/workspace/git-health?worktreeId=health-base');
      assert.equal(remote.statusCode, 200, remote.body);
      assert.equal(remote.json().baseBranch, 'origin/release');
      assert.ok(!remote.json().staleBranches.some((entry) => entry.name === 'release'));
      assert.equal(
        remote.json().staleBranches.find((entry) => entry.name === 'merged-topic').mergedInto,
        'origin/release',
      );
      git('update-ref', '-d', 'refs/remotes/origin/HEAD');
      git('update-ref', 'refs/remotes/upstream/stable', 'HEAD');
      git('symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/stable');
      assert.equal(
        (await app.inject('/api/workspace/git-health?worktreeId=health-base')).json().baseBranch,
        'upstream/stable',
      );
    } finally {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
