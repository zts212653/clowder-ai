import type { ThreadProposal } from './types/proposal.js';

type TaskStartProposal = Pick<
  ThreadProposal,
  | 'taskStartOwnerRevision'
  | 'declaredWorkMode'
  | 'reportingMode'
  | 'sourceThreadId'
  | 'parentThreadId'
  | 'approvedDevelopmentScope'
  | 'initialMessage'
>;

/** Match the explicit routing intent. The last recognized tag wins. */
function isIdeation(message: string): boolean {
  return [...message.matchAll(/#(ideate|execute)\b/gi)].at(-1)?.[1]?.toLowerCase() === 'ideate';
}

/** Shared by the approval card and dispatcher. The server still proves Task authority at admission. */
export function autoStartsApprovedTask(proposal: Partial<TaskStartProposal>): boolean {
  return (
    proposal.taskStartOwnerRevision !== undefined &&
    proposal.declaredWorkMode === 'subtask' &&
    proposal.reportingMode === 'final-only' &&
    proposal.sourceThreadId === proposal.parentThreadId &&
    !proposal.approvedDevelopmentScope &&
    !isIdeation(proposal.initialMessage ?? '')
  );
}

export function approvedTaskReviewers<T extends string>(preferredCats: readonly T[]): T[] {
  const [implementer, ...reviewers] = preferredCats;
  return [...new Set(reviewers.filter((catId) => catId !== implementer))];
}

/** Only the initial routing salutation is generated from assignments; body/code/quoted mentions remain prose. */
export function stripProposalLeadingMentions(text: string, handles: readonly string[]): string {
  let body = text.trimStart();
  const ordered = [...new Set(handles)].sort((a, b) => b.length - a.length);
  while (body.startsWith('@')) {
    const handle = ordered.find(
      (value) => body.startsWith(value) && (body.length === value.length || /\s/.test(body.charAt(value.length))),
    );
    if (!handle) break;
    body = body.slice(handle.length).trimStart();
  }
  return body;
}
