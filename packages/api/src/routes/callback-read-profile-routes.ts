/**
 * F231 KD-19: authenticated logical profile read surface.
 *
 * The caller never supplies userId/catId/relationshipKey. Callback auth owns
 * identity and the repository projects the current cat onto its stable persona.
 */

import { PROFILE_UPDATE_TARGET_LAYERS } from '@cat-cafe/shared';
import {
  CURRENT_CAPSULE_PROFILE_URI,
  CURRENT_CORPUS_PROFILE_URI,
  CURRENT_RELATIONSHIP_PROFILE_URI,
} from '@cat-cafe/shared/profile-contract';
import { profileRevisionOf } from '@cat-cafe/shared/profile-revision';
import { profileReadUsageResult } from '@clowder-ai/plugin-memory-contract/profile';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { createProfileMemoryProvider } from '../domains/plugin/host-surface/memory/profile-memory-provider.js';
import { profilePointerMissing, profilePointerResolved } from '../infrastructure/telemetry/instruments.js';
import { requireCallbackPrincipal } from './callback-auth-prehandler.js';

const READABLE_LAYERS = new Set<string>(PROFILE_UPDATE_TARGET_LAYERS);

export interface CallbackReadProfileDeps {
  relationshipKey(owner: string, catId: string): string;
  profileMemory?: Pick<ReturnType<typeof createProfileMemoryProvider>, 'get'>;
  readUsageProvider?: Pick<MemoryPluginHost, 'attempt'>;
}

export function registerCallbackReadProfileRoutes(app: FastifyInstance, deps: CallbackReadProfileDeps): void {
  app.get('/api/callbacks/profile', async (request, reply) => {
    const principal = requireCallbackPrincipal(request, reply);
    if (!principal) return;

    const query = z
      .object({
        layer: z.string().optional(),
        requestId: z.string().trim().min(1).max(200).optional(),
        expectedRevision: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/)
          .optional(),
      })
      .safeParse(request.query);
    if (!query.success) return reply.status(400).send({ error: 'invalid_profile_query' });
    const expectedRevision = query.data.expectedRevision;
    reply.header('Cache-Control', 'private, no-store');
    const finishRead = async <T extends { revision: string }>(memoryId: string, snapshot: T) => {
      const requestId = query.data.requestId;
      if (!requestId) return { ...snapshot, usageRecorded: false };
      if (!deps.readUsageProvider)
        return reply.status(503).send({ error: 'profile_read_recording_unavailable', readRequestId: requestId });
      try {
        const outcome = await deps.readUsageProvider.attempt(
          {
            operation: 'profile.read_usage',
            input: {
              requestId,
              memoryId,
              revision: snapshot.revision,
              principalKind: principal.kind,
              ...(principal.kind === 'invocation' ? { parentInvocationId: principal.parentInvocationId } : {}),
            },
          },
          {
            userId: principal.userId,
            catId: principal.catId,
            threadId: principal.kind === 'invocation' ? principal.threadId : 'default',
            invocationId: principal.kind === 'invocation' ? principal.invocationId : principal.agentKeyId,
            assertCurrent: async () => {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Profile request closed');
            },
          },
        );
        if (outcome.status === 'failed') throw outcome.error;
        if (profileReadUsageResult.parse(outcome.value) === 'conflict') {
          return reply.status(409).send({ error: 'profile_read_request_changed', readRequestId: requestId });
        }
        return { ...snapshot, readRequestId: requestId, usageRecorded: true };
      } catch (error) {
        request.log.warn({ err: error }, 'Profile read evidence could not be persisted');
        return reply.status(503).send({ error: 'profile_read_recording_unavailable', readRequestId: requestId });
      }
    };

    // Phase E: layer query param — auth resolved BEFORE layer dispatch (INV-6).
    const layer = query.data.layer ?? 'primer';
    if (!READABLE_LAYERS.has(layer)) {
      reply.status(400);
      return {
        error: 'invalid_target_layer',
        detail: `Unknown layer "${layer}"; valid: ${[...READABLE_LAYERS].join(', ')}`,
      };
    }

    const uri =
      layer === 'capsule'
        ? CURRENT_CAPSULE_PROFILE_URI
        : layer === 'corpus'
          ? CURRENT_CORPUS_PROFILE_URI
          : CURRENT_RELATIONSHIP_PROFILE_URI;
    let memoryId = layer;
    let relationshipKey: string | undefined;
    if (layer === 'primer') {
      // The Host binds the caller to the stable relationship key.
      try {
        relationshipKey = deps.relationshipKey(principal.userId, principal.catId);
      } catch {
        profilePointerMissing.add(1, { 'profile.layer': layer });
        return reply.status(404).send({ error: 'no_primer', uri });
      }
      memoryId = `primer:${relationshipKey}`;
    }

    const { profileMemory } = deps;
    if (!profileMemory) return reply.status(503).send({ error: `${layer}_target_unavailable`, uri });
    let entry: Awaited<ReturnType<typeof profileMemory.get>>;
    try {
      entry = await profileMemory.get(principal.userId, memoryId);
    } catch {
      return reply.status(503).send({ error: `${layer}_target_unavailable`, uri });
    }
    if (!entry || entry.id !== memoryId) {
      profilePointerMissing.add(1, { 'profile.layer': layer });
      return reply.status(404).send({ error: `no_${layer}`, uri, emptyRevision: profileRevisionOf('') });
    }
    if (expectedRevision && entry.revision !== expectedRevision) {
      return reply.status(409).send({ error: 'profile_revision_changed' });
    }
    profilePointerResolved.add(1, { 'profile.layer': layer });
    return finishRead(memoryId, {
      layer,
      uri,
      ...(relationshipKey ? { relationshipKey } : {}),
      content: entry.content,
      revision: entry.revision,
    });
  });
}
