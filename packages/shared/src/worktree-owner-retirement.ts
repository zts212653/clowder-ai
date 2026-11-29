import { z } from 'zod';

const prSource = z.string().regex(/^pr:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*$/);
export const worktreeOwnerRetirementSchema = z
  .object({
    path: z.string().min(1).max(4096).regex(/^\//, 'absolute worktree path required'),
    sourceRef: z.string().min(1).max(2000),
    expectedHead: z.string().regex(/^[a-f0-9]{40}$/),
    reason: z.string().trim().min(1).max(2000),
    confirmUnused: z.literal(true),
    cancellation: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('pr-closed-unmerged'), prSource }).strict(),
      z
        .object({
          kind: z.literal('human-stop-message'),
          messageId: z.string().min(1).max(128),
          quote: z.string().trim().min(1).max(4000),
          relatedPr: prSource.optional(),
        })
        .strict(),
    ]),
  })
  .strict();
export type WorktreeOwnerRetirement = z.infer<typeof worktreeOwnerRetirementSchema>;
