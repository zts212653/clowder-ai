import { z } from 'zod';
import { defineMcpCanonicalFactory } from '../tool-governance-migration.js';
import { callbackPost } from './callback-tools.js';
import type { ToolResult } from './file-tools.js';

const defineCanonicalTool = defineMcpCanonicalFactory('runtime-interaction-tools.ts', undefined, {
  resourceFamily: 'runtime-interaction',
  authority: 'local-runtime',
});

export const manageConversationDecisionInputSchema = {
  interactionId: z.string().trim().min(1).describe('Exact interactionId from the durable decision receipt or prompt.'),
  expectedRevision: z.number().int().positive().describe('Exact currently observed canonical revision.'),
  operationId: z.string().trim().min(1).max(200).describe('Stable idempotency id for this one transition.'),
  action: z
    .discriminatedUnion('kind', [
      z
        .object({
          kind: z
            .literal('settle_from_message')
            .describe('Settle from the exact owner message that triggered this turn.'),
          responseMessageId: z
            .string()
            .trim()
            .min(1)
            .describe('Exact later owner-authored message in the same thread.'),
        })
        .strict(),
      z
        .object({
          kind: z.literal('withdraw').describe('End this decision because the requester no longer needs an answer.'),
        })
        .strict(),
      z
        .object({
          kind: z.literal('supersede').describe('Replace this decision with a newly published conversation decision.'),
          replacementInteractionId: z.string().trim().min(1).describe('Exact newly published replacement interaction.'),
        })
        .strict(),
    ])
    .describe('One explicit requester-owned lifecycle transition.'),
};

export async function handleManageConversationDecision(input: {
  interactionId: string;
  expectedRevision: number;
  operationId: string;
  action:
    | { kind: 'settle_from_message'; responseMessageId: string }
    | { kind: 'withdraw' }
    | { kind: 'supersede'; replacementInteractionId: string };
}): Promise<ToolResult> {
  return callbackPost('/api/callbacks/runtime-interactions/conversation/manage', input, { enableOutbox: true });
}

export const runtimeInteractionTools = [
  defineCanonicalTool({
    name: 'cat_cafe_manage_conversation_decision',
    description:
      'Settle, withdraw, or supersede one durable conversation decision owned by the authenticated requester cat. ' +
      'Use when: the current owner message clearly answers that named pending question, the requester no longer needs an answer, or it has already published a replacement question. ' +
      'NOT for: creating a decision (use create_rich_block with awaitResponseV1), submitting an owner card response, inferring an answer from arbitrary text, or granting domain approval/Task acceptance. ' +
      'Output: a revision-bound canonical terminal RuntimeInteraction record; settle_from_message references the existing owner message and does not append a second answer turn. ' +
      'GOTCHA: expectedRevision and a stable operationId are mandatory, and settle_from_message accepts only the exact strict-auth owner message that triggered the current requester invocation.',
    inputSchema: manageConversationDecisionInputSchema,
    handler: handleManageConversationDecision,
    governance: {
      implementationExport: 'handleManageConversationDecision',
      action: 'update',
      risk: { level: 'write', openWorld: false },
      runtimeProfiles: ['full'],
      standaloneReason: {
        disposition: 'accepted-boundary',
        kind: 'side-effect-boundary',
        admissionRef: 'file:docs/features/F322-everyday-work-experience.md',
      },
    },
  }),
] as const;
