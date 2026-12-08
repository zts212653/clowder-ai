/**
 * F231 KD-19: authenticated logical profile read surface.
 *
 * The caller never supplies userId/catId/relationshipKey. Callback auth owns
 * identity and the repository projects the current cat onto its stable persona.
 */

import { PROFILE_UPDATE_TARGET_LAYERS } from '@cat-cafe/shared';
import { profileRevisionOf } from '@cat-cafe/shared/profile-revision';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  createProfileMemoryProvider,
  ProfileReadTargetResolver,
  RecordProfileReadEvidence,
} from '../domains/plugin/host-surface/memory/profile-memory-provider.js';
import { profilePointerMissing, profilePointerResolved } from '../infrastructure/telemetry/instruments.js';
import { requireCallbackPrincipal } from './callback-auth-prehandler.js';

export interface CallbackReadProfileDeps {
  resolveTarget: ProfileReadTargetResolver;
  profileMemory?: Pick<ReturnType<typeof createProfileMemoryProvider>, 'get'>;
  recordEvidence?: RecordProfileReadEvidence;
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
      if (!deps.recordEvidence)
        return reply.status(503).send({ error: 'profile_read_recording_unavailable', readRequestId: requestId });
      try {
        const result = await deps.recordEvidence({
          principal,
          requestId,
          memoryId,
          revision: snapshot.revision,
          assertCurrent: () => {
            if (request.raw.aborted || reply.raw.destroyed) throw new Error('Profile read callback closed');
          },
        });
        if (result === 'conflict')
          return reply.status(409).send({ error: 'profile_read_request_changed', readRequestId: requestId });
        return { ...snapshot, readRequestId: requestId, usageRecorded: true };
      } catch (error) {
        request.log.warn({ err: error }, 'Profile read evidence could not be persisted');
        return reply.status(503).send({ error: 'profile_read_recording_unavailable', readRequestId: requestId });
      }
    };

    // Phase E: layer query param — auth resolved BEFORE layer dispatch (INV-6).
    const requestedLayer = query.data.layer ?? 'primer';
    const layer = PROFILE_UPDATE_TARGET_LAYERS.find((candidate) => candidate === requestedLayer);
    if (!layer) {
      reply.status(400);
      return {
        error: 'invalid_target_layer',
        detail: `Unknown layer "${requestedLayer}"; valid: ${PROFILE_UPDATE_TARGET_LAYERS.join(', ')}`,
      };
    }

    const target = deps.resolveTarget({ userId: principal.userId, catId: principal.catId }, layer);
    if (target.status === 'missing_primer') {
      profilePointerMissing.add(1, { 'profile.layer': layer });
      return reply.status(404).send({ error: 'no_primer', uri: target.uri });
    }
    const { memoryId, uri, relationshipKey } = target;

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
