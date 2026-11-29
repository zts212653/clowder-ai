/** Host-admitted owner cancellation; intentionally has no standalone CLI flag. */

import { validateOrigin } from './worktree-origin.mjs';
import { isContainedIn } from './worktree-reaper-probes.mjs';

export const OWNER_CANCELLATION_FIELDS = Object.freeze([
  'disposition',
  'originSourceRef',
  'cancelKind',
  'cancelRef',
  'cancelReason',
]);

export function ownerCancellationFields(value) {
  return value?.disposition === 'abandoned'
    ? Object.fromEntries(OWNER_CANCELLATION_FIELDS.map((key) => [key, value[key]]))
    : {};
}

const validText = (value) => typeof value === 'string' && !!value.trim() && value.length <= 2000;

/** The authenticated Host supplies admission. Never derive it from labels or process.env. */
export function requireOwnerCancellation(entry, opts) {
  const admission = opts.cancelAdmission;
  if (admission === undefined) return false;
  const deny = (reason) => {
    throw new Error(`owner cancellation refused: ${reason}`);
  };
  if (opts.mode !== 'release' || opts.mergedAt !== undefined || opts.mergedPr !== undefined)
    deny('cannot combine cancellation with a merged, retained or check disposition');
  if ((opts.actor ?? opts.owner) !== entry.lifecycle.owner || opts.actor === 'worktree-lifecycle')
    deny('automatic or foreign actor');
  try {
    validateOrigin(entry.lifecycle.origin);
  } catch {
    deny('valid birth origin required');
  }
  const origin = entry.lifecycle.origin;
  if (
    admission.disposition !== 'abandoned' ||
    admission.owner !== entry.lifecycle.owner ||
    admission.userId !== origin.userId ||
    admission.threadId !== origin.threadId ||
    admission.originSourceRef !== origin.sourceRef
  )
    deny('owner, user, thread or birth source changed');
  if (
    !/^[0-9a-f]{40}$/.test(admission.expectedHead ?? '') ||
    opts.expectedHead !== admission.expectedHead ||
    entry.head !== admission.expectedHead
  )
    deny('exact HEAD changed');
  if (
    !['pr-closed-unmerged', 'human-stop-message'].includes(admission.cancelKind) ||
    !validText(admission.cancelRef) ||
    !validText(admission.cancelReason)
  )
    deny('invalid cancellation evidence');
  if (entry.lifecycle.policy !== 'merged') deny('merged-policy worktree required');
  if (isContainedIn(opts.repo, entry.head, 'origin/main') !== false)
    deny('HEAD is merged or containment is unknown; use ordinary finish for merged content');
  return true;
}
