/** Match PR evidence to a configured GitHub remote, without rewriting any remote or ref. */
import { git } from './worktree-reaper-probes.mjs';

function githubRepository(value) {
  let path;
  const scp = /^git@github\.com:([^\s?#]+)$/.exec(value);
  if (scp) path = scp[1];
  else {
    try {
      const url = new URL(value);
      if (
        !['https:', 'http:', 'ssh:'].includes(url.protocol) ||
        url.hostname !== 'github.com' ||
        url.search ||
        url.hash
      )
        return undefined;
      path = url.pathname.slice(1);
    } catch {
      return undefined;
    }
  }
  path = path.replace(/\.git$/, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(path) ? path.toLowerCase() : undefined;
}

export function prRepositoryRemote(repo, repository) {
  const remotes = git(repo, ['remote']);
  if (!remotes.ok) throw new Error('PR repository remotes unavailable');
  const matches = remotes.out
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .filter((name) => {
      if (!git(repo, ['check-ref-format', `refs/remotes/${name}/base`]).ok) return false;
      const configured = git(repo, ['config', '--get-all', `remote.${name}.url`]);
      const urls = configured.out.trim().split('\n').filter(Boolean);
      return (
        configured.ok && urls.length > 0 && urls.every((url) => githubRepository(url) === repository.toLowerCase())
      );
    });
  if (matches.includes('origin')) return 'origin';
  if (matches.length !== 1) throw new Error('PR repository needs one unambiguous configured remote');
  return matches[0];
}
