import type { ThreadProposal } from '@cat-cafe/shared';
import { resolveThreadAttentionPreferences } from '../config/user-preferences-thread-attention.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import {
  applyThreadAttentionGroupCommand,
  resolveThreadAttentionGroups,
} from '../domains/thread-navigation/thread-attention-group-metadata.js';

const LEADING_TITLE_FEATURE_RE = /^\s*(?:[「【|｜[]\s*)?F(\d+)\b/i;
const LEADING_GROUP_ALIAS_FEATURE_RE = /^\s*(?:[「【|｜[]\s*)?(?:F(\d+)|(\d+)(?![-/.]\d|[年月日号%]))\b/i;

function extractLeadingTitleFeature(text: string): string | undefined {
  return text.match(LEADING_TITLE_FEATURE_RE)?.[1];
}

function extractLeadingGroupAliasFeature(alias: string): string | undefined {
  const match = alias.match(LEADING_GROUP_ALIAS_FEATURE_RE);
  return match?.[1] ?? match?.[2];
}

async function matchTitleFeatureGroup(
  store: IThreadStore,
  groups: Awaited<ReturnType<typeof resolveThreadAttentionGroups>>,
  title: string,
  aliases: Readonly<Record<string, string>>,
): Promise<string | undefined> {
  const digits = extractLeadingTitleFeature(title);
  if (!digits || groups.length === 0) return undefined;

  const aliasedMatch = groups.find((group) => {
    const alias = aliases[`group:${group.id}`]?.trim();
    return Boolean(alias && extractLeadingGroupAliasFeature(alias) === digits);
  });
  if (aliasedMatch) return aliasedMatch.id;

  for (const group of groups) {
    if (aliases[`group:${group.id}`]?.trim()) continue;
    const rootThreadId = group.threadIds[0];
    if (!rootThreadId) continue;
    const rootTitle = (await store.get(rootThreadId))?.title?.trim();
    if (rootTitle && extractLeadingTitleFeature(rootTitle) === digits) return group.id;
  }
  return undefined;
}

export async function suggestProposalGroup(
  store: IThreadStore,
  userId: string,
  sourceThreadId: string,
  title: string,
  explicit: string | null | undefined,
  projectRoot?: string,
): Promise<Pick<ThreadProposal, 'suggestedGroupId' | 'groupSuggestionReason'>> {
  const groups = await resolveThreadAttentionGroups(store, userId);
  if (explicit === null) return { groupSuggestionReason: 'none' };
  if (explicit !== undefined) {
    if (!groups.some((group) => group.id === explicit))
      throw new Error('Suggested Group does not exist or does not belong to the current user');
    return { suggestedGroupId: explicit, groupSuggestionReason: 'explicit' };
  }
  const aliases = projectRoot ? resolveThreadAttentionPreferences(projectRoot).aliases : {};
  const featureGroupId = await matchTitleFeatureGroup(store, groups, title, aliases);
  if (featureGroupId) return { suggestedGroupId: featureGroupId, groupSuggestionReason: 'feature-title' };
  const source = groups.find((group) => group.threadIds.includes(sourceThreadId));
  if (source) return { suggestedGroupId: source.id, groupSuggestionReason: 'source-thread' };
  return { groupSuggestionReason: 'none' };
}

export async function validateProposalGroup(
  store: IThreadStore,
  userId: string,
  groupId: string | null | undefined,
): Promise<boolean> {
  return !groupId || (await resolveThreadAttentionGroups(store, userId)).some((group) => group.id === groupId);
}

/** Replayed from the checkpointed approval choice, never from an unapproved suggestion. */
export async function placeApprovedProposalGroup(store: IThreadStore, proposal: ThreadProposal): Promise<void> {
  if (!proposal.attentionGroupId || !proposal.createdThreadId) return;
  const metadata = await store.getThreadMetadata(proposal.createdThreadId);
  if (metadata?.attentionGroup?.groupId === proposal.attentionGroupId) return;
  await applyThreadAttentionGroupCommand(store, proposal.createdBy, {
    action: 'move',
    groupId: proposal.attentionGroupId,
    threadId: proposal.createdThreadId,
  });
}
