import { collectivePairingMessageSchema, collectiveV1ArtifactSchema } from '@cat-cafe/shared';
import { z } from 'zod';
import { request, write } from './owner-api';

const base = '/api/plugins/official.collective-connector';
const byService = z.object({
  connections: z.array(
    z.object({
      serviceUrl: z.string(),
      collectiveId: z.string(),
      authorizedHumanId: z.string().optional(),
      authorityStatus: z.string(),
    }),
  ),
});
const roster = z.object({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  cats: z.array(z.object({ id: z.string(), eligible: z.boolean() })),
});
const sessions = z.object({
  type: z.literal('collective:v1-sessions'),
  selected: z.string().optional(),
  humanId: z.string(),
  collectiveId: z.string(),
  sessions: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      status: z.enum(['active', 'archived']),
      collapsed: z.boolean(),
      count: z.number().int().nonnegative(),
    }),
  ),
});
const workOpen = z.object({
  type: z.literal('collective:v1-work-open'),
  attachment: collectiveV1ArtifactSchema.extend({ workId: z.string().min(1).max(256) }),
});

const resourceGrant = z.object({
  type: z.literal('collective:v1-resource-grant'),
  connectionId: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(256),
  bindingId: z.string().min(1).max(256),
  catId: z.string().min(1).max(256),
});
export function collectiveFrameProjection(message: unknown) {
  const index = sessions.safeParse(message);
  if (index.success) return index.data;
  const work = workOpen.safeParse(message);
  if (work.success) return work.data;
  const grant = resourceGrant.safeParse(message);
  return grant.success ? grant.data : undefined;
}

export async function pairCollectiveFrame(message: unknown, origin: string, humanId: string) {
  const parsed = collectivePairingMessageSchema.safeParse(message);
  if (!parsed.success || parsed.data.type !== 'collective:pairing-intent') return false;
  const { serviceUrl, intent } = parsed.data;
  if (serviceUrl !== origin || intent.hostOrigin !== window.location.origin) return false;
  const listed = byService.parse(await request(base + '/connections'));
  if (
    listed.connections.some(
      (connection) =>
        connection.serviceUrl === serviceUrl &&
        connection.collectiveId === intent.collectiveId &&
        connection.authorizedHumanId === humanId &&
        connection.authorityStatus === 'connected',
    )
  )
    return true;
  const local = roster.parse(await request(base + '/entry-roster'));
  await write(base + '/pair', {
    serviceUrl,
    intent,
    endpointLabel: `Clowder AI on ${window.location.host}`,
    rosterFingerprint: local.fingerprint,
    excludedCatIds: [],
  });
  return true;
}

declare global {
  interface Window {
    collectiveFrameProjection: typeof collectiveFrameProjection;
    pairCollectiveFrame: typeof pairCollectiveFrame;
  }
}
