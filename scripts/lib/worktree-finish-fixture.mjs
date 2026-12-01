/** Real Git fixtures shared by worktree-finish regressions. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRepositoryCoordinates } from '../brand-dictionary-helper.mjs';
import { finishWorktree } from '../worktree-finish.mjs';
import { createWorktree } from '../worktree-new.mjs';

export function worktreeRepositoryTargets() {
  const { home, public: host } = getRepositoryCoordinates();
  return [
    { repository: host, remote: 'upstream', baseRef: 'next' },
    { repository: home, remote: 'origin', baseRef: home === host ? 'next' : 'main' },
  ];
}

export const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
export const NOW = Date.now();
export const SOURCE = 'task:work:finish-fixture';
export const idle = () => ({ cwds: [], argv: [] });

export const connectedClient = (address = 'fsmonitor--daemon.ipc', bound = false) => `import os,socket,sys
s=socket.socket(socket.AF_UNIX); ${bound ? "s.bind('client.sock');" : ''} s.connect(${JSON.stringify(address)}); os.chdir('/')
print('ready',flush=True); sys.stdin.readline(); s.setblocking(False)
try:
 data=s.recv(1); print('eof' if not data else 'data',flush=True)
except BlockingIOError: print('open',flush=True)
sys.stdin.readline()
`;

export function fixture({ checkoutOptions, tempDirectory = tmpdir() } = {}) {
  const root = realpathSync(mkdtempSync(join(tempDirectory, 'worktree-finish-')));
  const repo = join(root, 'cat-cafe');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'extensions.worktreeConfig', 'true');
  writeFileSync(join(repo, 'README.md'), 'original\n');
  writeFileSync(join(repo, '.gitignore'), readFileSync(new URL('../../.gitignore', import.meta.url)));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const make = (name = 'cat-cafe-finish', policy = 'merged') => {
    const path = join(root, name);
    createWorktree({
      repo,
      path,
      branch: `test/${name}`,
      owner: 'codex61-sol',
      policy,
      ttlDays: policy === 'ttl' ? 1 : undefined,
      now: NOW,
      checkoutOptions,
    });
    return path;
  };
  const finish = (path, overrides = {}) =>
    finishWorktree({
      repo,
      path,
      owner: 'codex61-sol',
      sourceRef: SOURCE,
      now: NOW,
      cwdProbe: idle,
      dataRoot: join(root, 'data'),
      ...overrides,
    });
  return { root, repo, make, finish };
}
