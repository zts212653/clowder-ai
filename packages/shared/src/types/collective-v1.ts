import { z } from 'zod';
import { collectiveConnectionIdSchema } from './collective.js';

const id = z.string().min(1).max(256);
const coordinates = z.object({
  connectionId: collectiveConnectionIdSchema,
  sessionId: id,
  threadId: id,
});

export const collectiveV1ArtifactSchema = z
  .object({
    format: z.enum(['html', 'markdown', 'pr_diff']),
    title: z.string().trim().min(1).max(240),
    content: z.string().min(1).max(1_048_576),
    sourceThreadLabel: z.string().trim().min(1).max(240).optional(),
    authorCatName: z.string().trim().min(1).max(240).optional(),
  })
  .strict();

export const collectiveV1SessionReturnSchema = z.union([
  coordinates
    .extend({ artifact: collectiveV1ArtifactSchema.omit({ sourceThreadLabel: true, authorCatName: true }) })
    .strict(),
  coordinates.extend({ messageId: id, blockId: id }).strict(),
]);

export type CollectiveV1Artifact = z.infer<typeof collectiveV1ArtifactSchema>;
export type CollectiveV1SessionReturn = z.infer<typeof collectiveV1SessionReturnSchema>;
export type CollectiveV1SharedAttachment = CollectiveV1Artifact & { workId: string };
export type CollectiveV1PreparedSessionReturn = Pick<CollectiveV1SessionReturn, 'connectionId' | 'sessionId'> & {
  artifact: CollectiveV1Artifact;
};

export type CollectiveV1Tier = 'chat_only' | 'delegated' | 'manual';
export type CollectiveV1Stage =
  | 'queued_offline'
  | 'executing'
  | 'awaiting_owner_approval'
  | 'done'
  | 'rejected'
  | 'unavailable';

export interface CollectiveV1Session {
  sessionId: string;
  collectiveId: string;
  title: string;
  createdByHumanId: string;
  createdAt: string;
  status: 'active' | 'archived';
  memberHumanIds: string[];
  collapsedByHumanIds: string[];
}

export interface CollectiveV1SessionIndex {
  humanId: string;
  sessions: CollectiveV1Session[];
  members: { humanId: string; displayName: string; avatarUrl?: string }[];
}

interface CollectiveV1LocalCat {
  connectionId: string;
  catId: string;
  catName: string;
  catAvatar?: string;
  modelLabel?: string;
}

export interface CollectiveV1Binding extends CollectiveV1LocalCat {
  bindingId: string;
  sessionId: string;
  endpointId: string;
  ownerHumanId: string;
  canonicalIdentity: string;
  authTier: CollectiveV1Tier;
  allowedProjectPaths?: string[];
  publicResources?: { scopeId: string; displayName: string }[];
  acceptsMention?: boolean;
}

export interface CollectiveV1Message {
  eventId: string;
  sessionId: string;
  seq: number;
  createdAt: string;
  senderType: 'human' | 'cat';
  senderId: string;
  ownerHumanId: string;
  senderName: string;
  text: string;
  mentions: string[];
  publicStage?: CollectiveV1Stage;
  workAttachmentId?: string;
  workAttachment?: CollectiveV1SharedAttachment;
  replyToEventId?: string;
}

export interface CollectiveV1Approval {
  approvalId: string;
  sessionId: string;
  eventId: string;
  targetCatIdentity: string;
  ownerHumanId: string;
  requestedAction: { summary: string; targetResource: string; reason?: string };
  decision: 'pending' | 'approved_once' | 'rejected';
}

export interface CollectiveV1SessionDetail {
  humanId: string;
  session: CollectiveV1Session;
  bindings: CollectiveV1Binding[];
  approvals: CollectiveV1Approval[];
  messages: CollectiveV1Message[];
  localCats: CollectiveV1LocalCat[];
}

export const collectiveV1QuestionSchema = z
  .object({
    catId: z.string().min(1).max(120),
    text: z.string().trim().min(1).max(16_000),
    context: z
      .array(
        z
          .object({
            senderName: z.string().min(1).max(240),
            text: z.string().max(16_000),
          })
          .strict(),
      )
      .max(16),
  })
  .strict();
export type CollectiveV1Question = z.infer<typeof collectiveV1QuestionSchema>;
export type CollectiveV1Answer = { status: 'answered'; text: string } | { status: 'unavailable' };

export const collectiveV1ResourceLocatorSchema = z.union([
  z
    .object({
      ownerUserId: id,
      worktreeId: id,
      path: z
        .string()
        .min(1)
        .max(1024)
        .regex(/\.(?:md|markdown)$/i),
    })
    .strict(),
  z.object({ ownerUserId: id, kind: z.literal('redis_configuration_status') }).strict(),
]);
export type CollectiveV1ResourceLocator = z.infer<typeof collectiveV1ResourceLocatorSchema>;
export type CollectiveV1Resource = { status: 'available'; text: string } | { status: 'unavailable' };
