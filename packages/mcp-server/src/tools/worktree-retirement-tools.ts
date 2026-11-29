import { worktreeOwnerRetirementSchema } from '@cat-cafe/shared';
import { defineMcpCanonicalFactory } from '../tool-governance-migration.js';
import { callbackPost } from './callback-tools.js';

const defineTool = defineMcpCanonicalFactory('worktree-retirement-tools.ts', undefined, {
  resourceFamily: 'worktree-storage',
  authority: 'callback-owner',
});

export function handleRetireWorktree(input: unknown) {
  return callbackPost('/api/callbacks/retire-worktree', worktreeOwnerRetirementSchema.parse(input), {
    fetchTimeoutMs: 16 * 60_000,
    retryDelaysMs: [],
    enableOutbox: false,
  });
}
export const worktreeRetirementTools = [
  defineTool({
    name: 'cat_cafe_retire_worktree',
    description:
      'Archive and remove one unused, explicitly canceled, unmerged checkout belonging to the authenticated original owner. Use when: a locally bound PR was closed without merging, or after reading a real human stop decision and deciding this exact implementation has no remaining use. Not for: automatic cleanup, another owner or thread, merged work (use worktree:finish), dirty or busy checkouts, or changing birth provenance. Output: preserves the branch, unique ignored originals and private Git metadata in the native verified recovery archive, removes the checkout without force, and returns the actual abandoned released/removed receipt and restore command. Pass the current receipt sourceRef, exact HEAD, nonempty reason and confirmUnused=true. Human proof uses a verbatim quote from the original message; relatedPr must occur in that quote. The Host checks identity, original and scope; the caller remains responsible for interpreting the human decision. GOTCHA: a timeout is not proof of failure; run the same-source native worktree:finish --check before retrying. No automatic retries or Queue delivery occur.',
    inputSchema: worktreeOwnerRetirementSchema.shape,
    handler: handleRetireWorktree,
    governance: {
      implementationExport: 'handleRetireWorktree',
      action: 'delete',
      risk: { level: 'destructive', openWorld: false },
      runtimeProfiles: ['full'],
      standaloneReason: {
        disposition: 'accepted-boundary',
        kind: 'resource-entry',
        admissionRef: 'file:docs/architecture/ownership/cells/worktree-storage.md',
      },
    },
  }),
];
