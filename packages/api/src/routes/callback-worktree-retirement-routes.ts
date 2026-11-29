import { type WorktreeOwnerRetirement, worktreeOwnerRetirementSchema } from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  admitOwnerRetirement,
  type RetirementEntry,
  type RetirementEvidence,
  type RetirementPrincipal,
} from '../domains/worktree/owner-retirement-admission.js';
import { retirementPr, retirementPrsForHead, retirementRepository } from '../domains/worktree/owner-retirement-pr.js';
import { runOwnerRetirementWorker } from '../domains/worktree/owner-retirement-worker.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import type { CallbackRoutesOptions } from './callbacks.js';

type Options = Pick<CallbackRoutesOptions, 'registry' | 'messageStore' | 'threadStore' | 'taskStore'> & {
  projectRoot: string;
  scriptRoot: string;
};
const inspectedSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('entry'),
    entry: z
      .object({
        path: z.string(),
        head: z.string(),
        lifecycle: z
          .object({
            owner: z.string(),
            policy: z.string(),
            origin: z
              .object({ userId: z.string().optional(), threadId: z.string(), sourceRef: z.string() })
              .passthrough()
              .optional(),
            retention: z.object({ sourceRef: z.string(), head: z.string() }).passthrough().optional(),
            prSource: z.string().optional(),
          })
          .passthrough(),
      })
      .passthrough(),
  }),
  z.object({ kind: z.literal('receipt'), receipt: z.record(z.unknown()) }),
]);

function replayEntry(receipt: Record<string, unknown>, input: WorktreeOwnerRetirement, auth: RetirementPrincipal) {
  const origin = z.object({ userId: z.string(), threadId: z.string(), sourceRef: z.string() }).parse(receipt.origin);
  if (
    receipt.disposition !== 'abandoned' ||
    receipt.head !== input.expectedHead ||
    receipt.owner !== auth.catId ||
    receipt.cancelReason !== input.reason ||
    receipt.cancelKind !== input.cancellation.kind
  )
    throw new Error('completed receipt does not match this cancellation');
  return {
    path: input.path,
    head: input.expectedHead,
    lifecycle: {
      owner: auth.catId,
      policy: 'merged',
      origin,
      retention: { sourceRef: input.sourceRef, head: input.expectedHead },
      ...(input.cancellation.kind === 'pr-closed-unmerged' ? { prSource: String(receipt.cancelRef) } : {}),
    },
  };
}

export function registerCallbackWorktreeRetirementRoutes(app: FastifyInstance, opts: Options) {
  const inflight = new Map<string, { key: string; result: Promise<unknown> }>();
  app.post('/api/callbacks/retire-worktree', async (request, reply) => {
    const auth = requireCallbackAuth(request, reply);
    if (!auth) return;
    const parsed = worktreeOwnerRetirementSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_worktree_retirement', details: parsed.error.flatten() });
    if (!opts.threadStore || !opts.taskStore)
      return reply.code(503).send({ error: 'worktree_retirement_evidence_unavailable' });
    const { threadStore, taskStore } = opts;
    const input = parsed.data;
    const key = JSON.stringify([auth.catId, auth.userId, auth.threadId, input]);
    const prior = inflight.get(input.path);
    if (prior && prior.key !== key) return reply.code(409).send({ error: 'worktree_retirement_in_progress' });
    const result = prior?.result ?? executeOwnerRetirement(input, auth, opts, { threadStore, taskStore });
    if (!prior) inflight.set(input.path, { key, result });
    try {
      return { status: 'ok', receipt: await result };
    } catch (error) {
      request.log.warn({ err: error }, 'explicit owner worktree retirement failed');
      return reply.code(409).send(retirementFailure(error));
    } finally {
      if (inflight.get(input.path)?.result === result) inflight.delete(input.path);
    }
  });
}

function retirementFailure(error: unknown) {
  const recovery = error && typeof error === 'object' && 'recovery' in error ? { recovery: error.recovery } : {};
  return {
    error: 'worktree_retirement_blocked',
    reason: error instanceof Error ? error.message : 'retirement failed',
    ...recovery,
  };
}

async function executeOwnerRetirement(
  input: WorktreeOwnerRetirement,
  auth: import('../domains/cats/services/agents/invocation/InvocationRegistry.js').InvocationRecord,
  opts: Options,
  stores: Pick<RetirementEvidence, 'threadStore' | 'taskStore'>,
) {
  const { threadStore, taskStore } = stores;
  const base = { root: opts.projectRoot, input, owner: auth.catId };
  const inspected = inspectedSchema.parse(
    await runOwnerRetirementWorker(opts.scriptRoot, { ...base, operation: 'inspect' }),
  );
  const repository = await retirementRepository(opts.projectRoot);
  const deps: RetirementEvidence = {
    repository,
    messageStore: opts.messageStore,
    threadStore,
    taskStore,
    readPr: (source) => retirementPr(opts.projectRoot, source),
    findPrsForHead: (head) => retirementPrsForHead(opts.projectRoot, repository, head),
  };
  const currentAuthority = async () => {
    const current = await opts.registry.verifyLatest(auth.invocationId, auth.callbackToken);
    if (
      !current.ok ||
      current.record.catId !== auth.catId ||
      current.record.userId !== auth.userId ||
      current.record.threadId !== auth.threadId
    )
      throw new Error('original invocation authority is no longer current');
  };
  await currentAuthority();
  if (inspected.kind === 'receipt') {
    const receipt = inspected.receipt;
    const entry = replayEntry(receipt, input, auth);
    const admission = await admitOwnerRetirement(input, auth, entry, deps);
    await currentAuthority();
    if (admission.cancelRef !== receipt.cancelRef || entry.lifecycle.origin.sourceRef !== receipt.originSourceRef)
      throw new Error('completed receipt has different cancellation evidence');
    return receipt;
  }
  const admit = async (entry: RetirementEntry) => {
    await currentAuthority();
    const admission = await admitOwnerRetirement(input, auth, entry, deps);
    await currentAuthority();
    return admission;
  };
  const admission = await admit(inspected.entry);
  return runOwnerRetirementWorker(
    opts.scriptRoot,
    { ...base, operation: 'retire', cancelAdmission: admission },
    async (entry) => {
      const fresh = await admit(entry);
      if (JSON.stringify(fresh) !== JSON.stringify(admission))
        throw new Error('cancellation evidence changed before removal');
    },
  );
}
