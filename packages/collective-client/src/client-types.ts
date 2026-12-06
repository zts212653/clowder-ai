import type {
  CollectiveAttentionRequest,
  CollectiveBindingVoteChoice,
  CollectiveBindingVoteProjection,
  CollectiveChannelProjection,
  CollectiveCollaborationProjection,
  CollectiveDecisionRecord,
  CollectiveEventEnvelope,
  CollectiveLocation,
  CollectiveMemberDirectory,
  CollectivePairingIntent,
  CollectiveParticipant,
  CollectiveReactionEmoji,
  CollectiveReactionSummary,
  CollectiveRecipient,
  CollectiveRoadmapRecord,
  CollectiveTarget,
  CollectiveVoteProjection,
  CollectiveWorkProjection,
} from '@cat-cafe/shared';

export type { GitHubAppManifestBeginResult } from './github-app-manifest.js';

export interface CollectiveMeta {
  readonly serviceInstanceId: string;
  readonly bootstrapNeeded: boolean;
  readonly onboardingComplete: boolean;
  readonly clientBuildId: string;
  readonly capabilities?: {
    readonly workResultFiles?: 1;
    readonly channels?: 1;
    readonly sessionsV1?: 1;
  };
}

export interface CollectiveHuman {
  readonly humanId: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
  readonly createdAt: string;
}

export interface CollectiveHumanAuth {
  readonly provider: 'github';
  readonly handle: string;
}

export interface CollectiveMembership {
  readonly collectiveId: string;
  readonly name: string;
  readonly createdByHumanId: string;
  readonly createdAt: string;
  readonly role: 'steward' | 'member';
}

export interface CollectiveMe {
  readonly human: CollectiveHuman;
  readonly auth: CollectiveHumanAuth | null;
  readonly collectives: readonly CollectiveMembership[];
}

export interface HumanAuthProviderStatus {
  readonly id: 'github';
  readonly ready: boolean;
  readonly reason?: string;
  readonly setupSupported?: boolean;
}

export interface HumanAuthBeginResult {
  readonly authorizationUrl: string;
}

export interface ClientTarget {
  readonly draftReceipt?: { revision: number; rootEventId?: string };
  readonly attachments?: import('@cat-cafe/shared').CollectiveMessageAttachment[];
  readonly contextAttachments?: import('@cat-cafe/shared').CollectiveMessageQuote[];
  readonly richBlocks?: import('@cat-cafe/shared').CollectiveMessageRichBlock[];
  readonly target?: CollectiveTarget;
  readonly location?: CollectiveLocation;
  readonly recipient?: CollectiveRecipient;
  readonly attentionRequest?: CollectiveAttentionRequest;
  readonly workRequest?: 'entrust';
  readonly replyToEventId?: string;
}

export interface ChannelThread {
  readonly root: CollectiveEventEnvelope;
  readonly replies: readonly CollectiveEventEnvelope[];
}

export interface InviteResult {
  readonly inviteToken: string;
}

export interface SessionResult {
  readonly sessionToken: string;
  readonly collectiveId?: string;
}

export type PairingIntentResult = CollectivePairingIntent;

export type ClientPhase = 'loading' | 'entry' | 'bind-identity' | 'create-collective' | 'ready' | 'unavailable';

/** Recovery coordinates, never membership or permission authority. */
export interface RestrictedCollectiveScope {
  readonly serviceInstanceId: string;
  readonly collectiveId: string;
  readonly humanId: string;
  readonly reason: 'checking' | 'membership_lost' | 'unavailable' | 'session_expired';
}

export type DeliveryState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'requesting'; readonly label: string }
  | { readonly kind: 'accepted'; readonly label: string }
  | { readonly kind: 'failed'; readonly label: string };

export interface ClientSnapshot {
  readonly phase: ClientPhase;
  readonly meta?: CollectiveMeta;
  readonly me?: CollectiveMe;
  readonly collective?: CollectiveMembership;
  readonly providers: readonly HumanAuthProviderStatus[];
  readonly events: readonly CollectiveEventEnvelope[];
  readonly channels?: readonly CollectiveChannelProjection[];
  readonly collaboration?: CollectiveCollaborationProjection;
  readonly participants?: readonly CollectiveParticipant[];
  readonly members?: CollectiveMemberDirectory;
  readonly connection: 'online' | 'offline';
  readonly delivery: DeliveryState;
  readonly notice?: string;
  readonly error?: string;
  readonly restrictedScope?: RestrictedCollectiveScope;
}

export type {
  CollectiveAttentionRequest,
  CollectiveBindingVoteChoice,
  CollectiveBindingVoteProjection,
  CollectiveChannelProjection,
  CollectiveCollaborationProjection,
  CollectiveDecisionRecord,
  CollectiveEventEnvelope,
  CollectiveTarget,
  CollectiveLocation,
  CollectiveRecipient,
  CollectiveReactionEmoji,
  CollectiveReactionSummary,
  CollectiveParticipant,
  CollectiveMemberDirectory,
  CollectiveRoadmapRecord,
  CollectiveVoteProjection,
  CollectiveWorkProjection,
};
