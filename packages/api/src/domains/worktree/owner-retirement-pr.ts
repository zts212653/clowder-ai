import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorktreeOwnerRetirement } from '@cat-cafe/shared';
import { z } from 'zod';
import type { RetirementEntry, RetirementEvidence } from './owner-retirement-admission.js';

const exec = promisify(execFile);
const run = async (root: string, args: string[]) =>
  (await exec('gh', args, { cwd: root, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
export async function retirementRepository(root: string) {
  const repository = await run(root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('repository identity unavailable');
  return repository;
}
export async function retirementPr(root: string, sourceRef: string) {
  const parsed = /^pr:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(sourceRef);
  if (!parsed) throw new Error('invalid PR reference');
  const endpoint = `repos/${parsed[1]}/pulls/${parsed[2]}`;
  const [body, commitList] = await Promise.all([
    run(root, ['api', endpoint]),
    run(root, ['api', '--paginate', `${endpoint}/commits`, '--jq', '.[].sha']),
  ]);
  const raw: unknown = JSON.parse(body);
  const pr = z
    .object({
      merged: z.boolean(),
      state: z.enum(['open', 'closed']),
      commits: z.number().int().positive(),
      base: z.object({ repo: z.object({ full_name: z.literal(parsed[1]) }) }),
      head: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
    })
    .parse(raw);
  const commits = commitList.split(/\s+/).filter(Boolean);
  if (
    commits.length !== pr.commits ||
    !commits.includes(pr.head.sha) ||
    commits.some((sha) => !/^[a-f0-9]{40}$/.test(sha))
  )
    throw new Error('incomplete PR membership');
  return { sourceRef, state: pr.merged ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : 'OPEN', commits };
}

/** The Host discovers every associated PR; caller omissions never narrow this authoritative set. */
export async function retirementPrsForHead(root: string, repository: string, head: string) {
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('exact HEAD required for PR discovery');
  const body = await run(root, [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repository}/commits/${head}/pulls?per_page=100`,
  ]);
  const pages = z
    .array(
      z.array(
        z.object({
          number: z.number().int().positive().safe(),
          base: z.object({ repo: z.object({ full_name: z.literal(repository) }) }),
        }),
      ),
    )
    .min(1)
    .parse(JSON.parse(body));
  return [...new Set(pages.flat().map((pr) => `pr:${repository}#${pr.number}`))];
}

export async function admitRetirementPrs(
  input: WorktreeOwnerRetirement,
  entry: RetirementEntry,
  deps: RetirementEvidence,
) {
  const birth = entry.lifecycle.origin?.sourceRef;
  const originPr = birth?.startsWith('pr:') ? birth : undefined;
  const binding = entry.lifecycle.prSource ?? originPr;
  const closed = input.cancellation.kind === 'pr-closed-unmerged';
  if (input.cancellation.kind === 'pr-closed-unmerged' && binding !== input.cancellation.prSource)
    throw new Error('owner retirement refused: closed PR is not the local worktree binding');
  const explicit =
    input.cancellation.kind === 'human-stop-message' ? input.cancellation.relatedPr : input.cancellation.prSource;
  const required = new Set([binding, explicit].filter((ref): ref is string => !!ref));
  const candidates = [
    ...new Set([...(await deps.findPrsForHead(entry.head)), ...required, ...(originPr ? [originPr] : [])]),
  ].sort();
  const associated = new Set<string>();
  // Bound concurrent gh calls while retaining all pages and every candidate. Every native guard
  // starts this lookup afresh; no stale discovery result survives a slow archive.
  for (let offset = 0; offset < candidates.length; offset += 4) {
    await Promise.all(
      candidates.slice(offset, offset + 4).map(async (source) => {
        if (!source.startsWith(`pr:${deps.repository}#`))
          throw new Error('owner retirement refused: foreign PR repository');
        const truth = await deps.readPr(source);
        if (truth.sourceRef !== source || !['OPEN', 'CLOSED', 'MERGED'].includes(truth.state))
          throw new Error('owner retirement refused: incomplete PR truth');
        if (!truth.commits.includes(entry.head)) {
          if (required.has(source))
            throw new Error('owner retirement refused: bound PR does not contain this exact HEAD');
          return;
        }
        associated.add(source);
        if (truth.state === 'MERGED') throw new Error('owner retirement refused: associated exact-HEAD PR is merged');
        if (closed && truth.state === 'OPEN')
          throw new Error('owner retirement refused: associated exact-HEAD PR is still open');
      }),
    );
  }
  return { checkedPrSources: candidates, associatedPrSources: [...associated].sort() };
}

/** Exact reference matching only; never infer a stop decision from prose keywords. */
export function quoteCitesPr(quote: string, source: string, repository: string) {
  const references =
    /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\b|(?:pr:)?([\w.-]+\/[\w.-]+)#([1-9]\d*)\b|(?<![\w/#])#([1-9]\d*)\b/g;
  for (const match of quote.matchAll(references)) {
    if (match[1] && `pr:${match[1]}#${match[2]}` === source) return true;
    if (match[3] && `pr:${match[3]}#${match[4]}` === source) return true;
    if (match[5] && `pr:${repository}#${match[5]}` === source) return true;
  }
  return false;
}
