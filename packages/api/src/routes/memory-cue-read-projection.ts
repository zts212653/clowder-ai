import type { CatId, MatterReadSummary } from '@cat-cafe/shared';
import {
  admitInvocationThread,
  admitOwnedInvocation,
  type InvocationReadFailure,
} from '../domains/cats/services/stores/invocation-ownership.js';
import type {
  CueInvocationReader,
  MemoryCueInvocationCueEntry,
} from '../domains/memory/cue/project-invocation-cues.js';
import type { MemoryCueInvocationReadOptions } from './memory-cue-invocation-read.js';

interface OwnerCue extends Omit<MemoryCueInvocationCueEntry, 'readDetails'> {
  matterRead?: MatterReadSummary;
}
export type OwnerCueRead = InvocationReadFailure | { status: 200; cues: OwnerCue[] };

export function cueThreadAccess(opts: MemoryCueInvocationReadOptions, userId: string, threadId: string) {
  return admitInvocationThread(opts.threadStore, userId, threadId);
}

/** The same owner projection backs the legacy single read and the bounded batch. */
export async function readOwnerCueInvocation(
  opts: MemoryCueInvocationReadOptions,
  readCues: CueInvocationReader,
  userId: string,
  threadId: string,
  invocationId: string,
  includeMatter: boolean,
): Promise<OwnerCueRead> {
  const access = await admitOwnedInvocation(opts, userId, threadId, invocationId);
  if (access.status !== 200) return access;
  const cats = access.consumerCatIds;
  let entries: Awaited<ReturnType<CueInvocationReader>>;
  try {
    entries = await readCues(userId, threadId, invocationId);
  } catch {
    return { status: 503, error: 'Cue source unavailable' };
  }
  const cues: OwnerCue[] = [];
  for (const cue of entries) {
    if (cue.resolverFamily !== 'matter') {
      cues.push(cue);
      continue;
    }
    if (!includeMatter || !cats.includes(cue.consumerCatId as CatId) || !cue.readDetails) continue;
    const read = await opts.readMatterReceipt?.(
      { userId, catId: cue.consumerCatId, threadId, invocationId },
      cue.readDetails,
    );
    const matterRead: MatterReadSummary =
      read?.status === 'current'
        ? {
            status: 'current',
            matterId: read.page.matter.matterId,
            title: read.page.matter.title,
            messageCount: new Set(
              read.page.entries.flatMap((entry) =>
                entry.quote && 'messageId' in entry.source
                  ? [`${entry.source.threadId}:${entry.source.messageId}`]
                  : [],
              ),
            ).size,
            ...(read.page.entries.some((entry) => entry.summary)
              ? { summaryCount: read.page.entries.filter((entry) => entry.summary).length }
              : {}),
          }
        : read?.status === 'changed'
          ? { status: 'changed', matterId: cue.readDetails.matterId }
          : { status: 'not_available' };
    const { readDetails: _details, ...projection } = cue;
    cues.push({ ...projection, ...(matterRead.status === 'not_available' ? { sourceAnchor: '' } : {}), matterRead });
  }
  return finalizeOwnerCueRead(opts, userId, threadId, invocationId, { status: 200, cues });
}

/** A later batch item may revoke an earlier item's authority before publication. */
export async function finalizeOwnerCueRead(
  opts: MemoryCueInvocationReadOptions,
  userId: string,
  threadId: string,
  invocationId: string,
  result: OwnerCueRead,
): Promise<OwnerCueRead> {
  const access = await admitOwnedInvocation(opts, userId, threadId, invocationId);
  if (access.status !== 200) return access;
  if (result.status !== 200 || !result.cues.some((cue) => cue.resolverFamily === 'matter')) return result;
  const cats = access.consumerCatIds;
  return {
    status: 200,
    cues: result.cues.filter((cue) => cue.resolverFamily !== 'matter' || cats.includes(cue.consumerCatId as CatId)),
  };
}
