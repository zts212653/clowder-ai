/** Match PR evidence to a configured GitHub remote, without rewriting any remote or ref. */
import { getRepositoryCoordinates } from '../brand-dictionary-helper.mjs';
import { readPublicationBranches } from './publication-branches.mjs';
import { git } from './worktree-reaper-probes.mjs';

function githubRepository(value) {
  if (!value || /[\s\0]/.test(value)) return undefined;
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

function publicRepository(value) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      value,
    );
  return match?.[1].toLowerCase();
}

function configuredIdentity(repo, name, repository, { publicFetch = false } = {}) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.startsWith('-') ||
    !git(repo, ['check-ref-format', `refs/remotes/${name}/base`]).ok
  )
    return undefined;
  const configured = git(repo, ['config', '-z', '--get-all', `remote.${name}.url`]);
  const push = git(repo, ['config', '-z', '--get-all', `remote.${name}.pushurl`]);
  if (!configured.ok || (!push.ok && push.code !== 1)) return undefined;
  const urls = configured.out.split('\0').slice(0, -1);
  const pushUrls = push.ok ? push.out.split('\0').slice(0, -1) : [];
  const identityUrls = publicFetch ? urls : [...urls, ...pushUrls];
  const parse = publicFetch ? publicRepository : githubRepository;
  if (!urls.length || !identityUrls.every((url) => parse(url) === repository.toLowerCase())) return undefined;
  return { name, urls, pushUrls };
}

/** A single-call selection must still name a registered remote of the PR repository. */
export function prRepositoryRemoteIdentity(repo, repository, requestedRemote) {
  const remotes = git(repo, ['remote']);
  if (!remotes.ok) throw new Error('PR repository remotes unavailable');
  const names = remotes.out.trim().split(/\s+/).filter(Boolean);
  if (requestedRemote !== undefined) {
    const selected = names.includes(requestedRemote) && configuredIdentity(repo, requestedRemote, repository);
    if (!selected)
      throw new Error('selected PR remote must be registered, valid and match the PR repository in every URL');
    return selected;
  }
  const matches = names.map((name) => configuredIdentity(repo, name, repository)).filter(Boolean);
  const origin = matches.find((remote) => remote.name === 'origin');
  if (origin) return origin;
  if (matches.length !== 1) throw new Error('PR repository needs one unambiguous configured remote');
  return matches[0];
}

export function prRepositoryRemote(repo, repository, requestedRemote) {
  return prRepositoryRemoteIdentity(repo, repository, requestedRemote).name;
}

/** Pick the canonical integration branch for ordinary finish or automatic worktree maintenance. */
export function worktreeMergeTarget(repo, fallbackRef = null) {
  const remotes = git(repo, ['remote', '-v']);
  if (!remotes.ok) return null;
  const { home, public: host } = getRepositoryCoordinates();
  const branches = new Map([
    [home, 'main'],
    [host, readPublicationBranches().integrationBranch],
    [`${host}-plugins`, 'main'],
  ]);
  const fetchRemotes = remotes.out.split('\n').flatMap((line) => {
    const [name, url, direction] = line.trim().split(/\s+/);
    if (direction !== '(fetch)') return [];
    const publicationRepo = publicRepository(url);
    const homeRepo = githubRepository(url);
    const repository =
      publicationRepo === host || publicationRepo === `${host}-plugins`
        ? publicationRepo
        : home !== host && homeRepo === home
          ? homeRepo
          : undefined;
    return [{ name, url, repository }];
  });
  const official = fetchRemotes.filter(({ repository }) => branches.has(repository));
  if (!official.length) {
    const managedNames = [...branches.keys()].map((slug) => slug.split('/')[1]);
    const isFork = fetchRemotes.some(({ url }) =>
      managedNames.includes(
        url
          .replace(/\/?$/, '')
          .replace(/\.git$/i, '')
          .split(/[/:]/)
          .at(-1)
          ?.toLowerCase(),
      ),
    );
    return fallbackRef && !isFork ? { ref: fallbackRef, repository: null, branch: null } : null;
  }
  // In a public export both dictionary coordinates name the public Host.
  const homeOrigin =
    home === host ? undefined : official.find(({ name, repository }) => name === 'origin' && repository === home);
  if (!homeOrigin && new Set(official.map(({ repository }) => repository)).size !== 1) return null;
  const selected =
    homeOrigin ??
    official.find(({ name }) => name === 'upstream') ??
    official.find(({ name }) => name === 'origin') ??
    official[0];
  // Public merge evidence comes from the official fetch ref; explicit PR selection validates every URL.
  const publicFetch = selected.repository === host || selected.repository === `${host}-plugins`;
  if (!configuredIdentity(repo, selected.name, selected.repository, { publicFetch })) return null;
  const branch = branches.get(selected.repository);
  return { repository: selected.repository, branch, ref: `refs/remotes/${selected.name}/${branch}` };
}
