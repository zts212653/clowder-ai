import { type MessageOutputOwner, readProviderSummary } from '@cat-cafe/shared';
import type { DraftRecord } from '../../stores/ports/DraftStore.js';
import { providerSummaryFromParts, restoreTextSourceParts } from '../../text-provenance.js';
import { projectAuthoredTextParts } from '../message-output-authored-text.js';

/** New drafts have separate summaries; old in-flight drafts retain their original range provenance. */
export function readResponseDraftOutput(draft: DraftRecord, owner: MessageOutputOwner) {
  const parts = restoreTextSourceParts(draft.content, draft.textProvenance, owner);
  const summary = readProviderSummary(draft.extra?.providerSummary, owner);
  const legacy = providerSummaryFromParts(owner, parts);
  const providerSummary =
    summary && legacy ? { ...summary, content: [summary.content, legacy.content].join('\n\n') } : (summary ?? legacy);
  return {
    parts,
    content: projectAuthoredTextParts(parts, (content) => content).authoredContent.trim(),
    ...(providerSummary ? { providerSummary } : {}),
  };
}
