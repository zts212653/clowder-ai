import { z } from 'zod';
import type { MessageOutputOwner } from './message-output-layout.js';

/** Provider-tagged narration, owned by one response and kept outside its authored body. */
const providerSummarySchema = z
  .object({
    v: z.literal(1),
    owner: z.object({ threadId: z.string(), catId: z.string(), turnInvocationId: z.string() }).strict(),
    content: z.string().min(1),
  })
  .strict();

export type ProviderSummary = z.infer<typeof providerSummarySchema>;

export function readProviderSummary(value: unknown, owner?: MessageOutputOwner): ProviderSummary | undefined {
  const parsed = providerSummarySchema.safeParse(value);
  if (!parsed.success) return undefined;
  if (!owner) return parsed.data;
  const source = parsed.data.owner;
  return source.threadId === owner.threadId &&
    source.catId === owner.catId &&
    source.turnInvocationId === owner.turnInvocationId
    ? parsed.data
    : undefined;
}
