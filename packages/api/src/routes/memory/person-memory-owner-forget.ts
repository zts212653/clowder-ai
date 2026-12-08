import {
  type PeoplePersonForgetInput,
  peoplePersonForgetResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyRequest } from 'fastify';
import {
  OwnerMemoryActionEvidenceIssuer,
  ownerActionRequestDigest,
  verifyOwnerMemoryActionEvidence,
} from '../../domains/memory/people/OwnerMemoryActionEvidenceIssuer.js';
import type { OwnerMemoryActionCommand } from '../../domains/memory/people/person-memory-owner-action-contract.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { authorizeOwnerBrowserAction, type OwnerBrowserActionContext } from '../owner-memory-browser-auth.js';

const issuer = new OwnerMemoryActionEvidenceIssuer();

export async function dispatchOwnerPersonForget(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  request: FastifyRequest,
  browser: OwnerBrowserActionContext,
  ownerUserId: string,
  command: Extract<OwnerMemoryActionCommand, { action: 'hard_forget_person' }> & {
    requestId: PeoplePersonForgetInput['requestId'];
  },
) {
  const requestedAt = Date.now();
  const requestDigest = ownerActionRequestDigest(ownerUserId, command);
  const evidence = issuer.issue({
    ...browser,
    ownerUserId,
    command,
    requestDigest,
    sourceState: 'unavailable_erasure_only',
    issuedAt: requestedAt,
  });
  const assertWriteCurrent = () => {
    request.assertSessionCurrent?.();
    const live = authorizeOwnerBrowserAction(request);
    if (
      request.raw.aborted ||
      live?.sessionBindingId !== browser.sessionBindingId ||
      !verifyOwnerMemoryActionEvidence({ evidence, ownerUserId, command, requireLiveIssuerCapability: true })
    )
      throw new Error('Owner forget authorization changed');
  };
  const { action, ...fields } = command;
  const input = { kind: 'browser_person', ...fields } as const;
  assertWriteCurrent();
  const outcome = await provider.attempt(
    { operation: 'people.forget', input },
    {
      catId: 'user',
      userId: ownerUserId,
      threadId: 'person-memory',
      invocationId: command.requestId,
      memoryPrivateOwnerAccess: true,
      memoryPeoplePersonForget: { input, requestedAt },
      assertCurrent: async () => assertWriteCurrent(),
      assertWriteCurrent,
    },
  );
  if (outcome.status === 'failed') return { action, outcome: 'mutation_unavailable' } as const;
  const parsed = peoplePersonForgetResultSchema.parse(outcome.value);
  return 'receipt' in parsed
    ? {
        action,
        outcome: parsed.outcome === 'purged' ? ('applied' as const) : ('replayed' as const),
        receipt: parsed.receipt,
      }
    : { action, outcome: parsed.outcome };
}
