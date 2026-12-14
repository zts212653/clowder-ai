import { z } from 'zod';

const reviewItem = z.object({
  id: z.string(),
  kind: z.enum(['mode_entered', 'message', 'mode_exited']),
  text: z.string(),
  completedAt: z.number(),
});

/** A provider-neutral update from a single authorized native review. */
export const agentAdapterReviewSnapshot = z.object({
  status: z.enum(['running', 'completed', 'failed']),
  runtimeSessionId: z.string().min(1),
  reviewThreadId: z.string().min(1),
  turnId: z.string().min(1),
  items: z.array(reviewItem),
  result: z
    .object({
      status: z.enum(['completed', 'failed']),
      summary: z.string().optional(),
      errorCode: z.string().optional(),
    })
    .optional(),
});

export type AgentAdapterReviewItem = Readonly<z.infer<typeof reviewItem>>;
export type AgentAdapterReviewSnapshot = Readonly<Omit<z.infer<typeof agentAdapterReviewSnapshot>, 'items'>> & {
  readonly items: readonly AgentAdapterReviewItem[];
};

export type AgentAdapterReviewEvent =
  | {
      kind: 'accepted';
      reviewThreadId: string;
      turnId: string;
      items: readonly AgentAdapterReviewItem[];
    }
  | { kind: 'item'; item: AgentAdapterReviewItem }
  | {
      kind: 'settled';
      status: 'completed' | 'failed' | 'interrupted';
      hasError: boolean;
    };
