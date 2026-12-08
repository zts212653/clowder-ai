import { AsyncLocalStorage } from 'node:async_hooks';
import type { OwnerAuthProvenance } from '../../cats/services/agents/invocation/owner-auth-provenance.js';
import type { ToolExecutionPolicy } from '../../cats/services/types.js';
import type { MemoryReadItem, MemoryReadPrincipal } from '../../memory/read-usage/MemoryDirectReadEvidence.js';
import { withoutOwnerOperationContext } from './plugin-owner-operation-context.js';
import { withoutPluginOwnerRequestContext } from './plugin-owner-request-context.js';

export { currentPluginOwnerRequestContext } from './plugin-owner-request-context.js';

/** Host-verified caller metadata, separate from the package's business input. */
export interface PluginCallContext {
  readonly catId: string;
  readonly threadId: string;
  readonly userId: string;
  readonly invocationId: string;
  /** Native facts held only during a declared provider presentation action. */
  readonly lifecyclePresentationPermit?: import('../declared/lifecycle/lifecycle-provider-presentation.js').LifecyclePresentationPermit;
  /** Transcript sources for a public reply must exclude scoped content. */
  readonly publicReply?: boolean;
  /** Authenticated direct-local owner access to private memory files. */
  readonly memoryPrivateOwnerAccess?: boolean;
  /** Admitted Owner operation for the curation settings and status UI. */
  readonly memoryCuration?: 'config.get' | 'config.set' | 'status';
  /** Capture selected by an admitted local Owner replay request. */
  readonly memoryQueryReplay?: { readonly captureId: number };
  readonly memoryPerspectivePlanId?: string;
  readonly memorySearchAnswerRead?: {
    readonly messageId: string;
    readonly blockId: string;
    readonly signal?: AbortSignal;
  };
  readonly memorySearchAnswerPublication?: import('../host-surface/memory/search/memory-search-answer-publication.js').NativeSearchAnswerPublicationScope;
  readonly memoryMessageNavigation?: {
    readonly input: import('@clowder-ai/plugin-memory-contract/search').MessageNavigationSourceInput;
    readonly signal?: AbortSignal;
  };
  readonly memoryRecallPage?: { readonly threadId?: string };
  readonly memoryRecallLifecycle?: import('@clowder-ai/plugin-memory-contract/recall').MemoryRecallLifecycleRequest;
  readonly memoryRecallTrajectory?: import('@clowder-ai/plugin-memory-contract/recall').MemoryRecallTrajectoryRequest;
  readonly memoryRecallThreadEvents?: { readonly threadId: string; readonly includeMatter: boolean };
  readonly memoryBrakeSourceEventId?: string;
  readonly memoryCueInvocation?: import('../host-surface/memory/cue/memory-cue-invocation.js').NativeCueInvocationScope;
  readonly memoryCueTools?: import('../host-surface/memory/cue/memory-cue-tools.js').MemoryCueToolScope;
  readonly memoryPageDocuments?:
    | {
        readonly kind: 'search';
        readonly query: string;
        readonly depth: 'summary' | 'raw';
        readonly limit: number;
        readonly signal?: AbortSignal;
        readonly deadlineAt?: number;
      }
    | { readonly kind: 'detail'; readonly collectionId: string; readonly anchor: string };
  readonly memoryKnowledgeApproval?: { readonly markerId: string; readonly targetCollectionId?: string };
  readonly memoryKnowledgeRead?: true;
  /** Exact Library read authorized by the current legacy HTTP ingress. */
  readonly memoryLibraryRead?: {
    readonly operation: import('@clowder-ai/plugin-memory-contract/library').LibraryReadDispatch['operation'];
    readonly collectionId?: string;
  };
  /** Exact normalized query and cancellation bound by a Host memory search caller. */
  readonly memorySearch?: { readonly query: string; readonly signal?: AbortSignal };
  /** Host's authenticated proposal callback owns the exact upstream capture and publication. */
  readonly memoryPeopleProposal?: true;
  readonly memoryPeopleOpportunity?: import('../host-surface/memory/people/memory-people-opportunity.js').MemoryPeopleOpportunityScope;
  /** Host prompt assembly grants a read-only F281 subject lookup. */
  readonly memoryPeopleSubject?: true;
  readonly memoryPeopleDeferredRead?: true;
  readonly memoryPeopleDeferredCapture?: import('@cat-cafe/shared').DeferredPersonMemoryInput;
  /** Exact owner-browser command. Credentials stay in the Host activator context. */
  readonly memoryPeopleBrowserOwnerAction?: {
    readonly scope: import('@clowder-ai/plugin-memory-contract/people').PeopleBrowserOwnerActionScope;
    readonly browser: { readonly sessionBindingId: string; readonly csrfToken: string };
    readonly requestedAt: number;
  };
  readonly memoryPeoplePersonForget?: {
    readonly input: import('@clowder-ai/plugin-memory-contract/people').PeoplePersonForgetInput;
    readonly requestedAt: number;
  };
  readonly memoryPeopleProposalForget?: {
    readonly input:
      | { kind: 'inspect'; proposalId: string }
      | import('@clowder-ai/plugin-memory-contract/people').PeopleProposalForgetWriteInput;
    readonly requestedAt: number;
  };
  readonly memoryThreadOverview?:
    | { readonly kind: 'opening'; readonly sourceMessageId: string; readonly signal: AbortSignal }
    | { readonly kind: 'read'; readonly threadId: string; readonly signal?: AbortSignal };
  readonly memoryTasteBrowse?: import('@clowder-ai/plugin-memory-contract/taste').TasteViewDispatch;
  readonly memoryTasteCapture?: {
    readonly input: import('@clowder-ai/plugin-memory-contract/proposals').TasteProposalCaptureInput;
    readonly originMessageId: string;
  };
  readonly memoryTasteProposal?: {
    readonly proposalId: string;
    readonly action?: 'approve' | 'reject';
    readonly decidedAt?: number;
    readonly rejectionReason?: string;
    readonly decisionDigest?: string;
    readonly decisionFence?: import('../../taste/services/RedisTasteDecisionAuthority.js').TasteDecisionAuthorityFence;
  };
  readonly memoryApprovalRead?: import('@clowder-ai/plugin-memory-contract/proposals').MemoryApprovalReadInput;
  readonly memoryProfileCapture?: {
    readonly input: import('@clowder-ai/plugin-memory-contract/proposals').ProfileProposalCaptureInput;
    isLatest(): Promise<boolean>;
  };
  readonly memoryProfileProposal?: {
    readonly proposalId: string;
    readonly action?: 'approve' | 'reject';
    readonly rejectionReason?: string;
    readonly lockKey?: string;
  };
  readonly memoryEntityCapture?: import('@clowder-ai/plugin-memory-contract/proposals').EntityProposalCaptureInput;
  readonly memoryEntityProposal?: {
    readonly proposalId: string;
    readonly action: 'approve' | 'resolve' | 'reject';
    readonly decidedAt: number;
    readonly decisionFingerprint: string;
    readonly rejectionReason?: string;
  };
  readonly memoryEventPage?: import('../host-surface/memory/events/memory-event-page-source.js').NativeEventPageSourceScope;
  readonly memoryEventCorrectionCapture?: {
    readonly input: import('@cat-cafe/shared').EventMemoryCorrectionProposalInput;
    isLatest(): Promise<boolean>;
  };
  readonly memoryEventCorrection?: {
    readonly proposalId: string;
    readonly action?: 'approve' | 'reject';
    readonly decidedAt?: number;
    readonly rejectionReason?: string;
  };
  readonly memoryPeopleDeferredAction?: {
    readonly receiptId: string;
    readonly requestId: string;
    readonly expectedRevision: string;
    readonly action: 'withdraw' | 'forget';
  };
  /** Redaction of the exact item admitted by the corresponding callback or Owner confirmation. */
  readonly memoryPeopleRedaction?: {
    readonly scope: import('@clowder-ai/plugin-memory-contract/people').PeopleRedactionScope;
    readonly at: number;
  };
  /** One callback mutation, pinned to its canonical source before entering Plugin. */
  readonly memoryPeopleOwnerMutation?: {
    readonly scope: import('@clowder-ai/plugin-memory-contract/people').PeopleOwnerMutationScope;
    readonly sourceMessageRef: { readonly kind: 'message'; readonly threadId: string; readonly messageId: string };
    readonly at: number;
  };
  /** Exact proposal authorized by the Owner decision ingress. */
  readonly memoryPeopleDecision?: { proposalId: string };
  readonly memoryPeopleProposalStatus?: { readonly proposalId: string };
  readonly memoryPeopleRead?: {
    readonly principal: MemoryReadPrincipal;
    digest(items: readonly MemoryReadItem[]): string;
  };
  /** Issued per admitted native action by Host; never accepted from tool input. */
  readonly nativeAction?: { readonly id: string; readonly contributionId: string; readonly method: string };
  /** Set only inside the Host's admitted project-output dispatcher. */
  readonly outputOperation?: { readonly id: string };
  /** Host-only authenticated lookup; never serialized into package identity or action input. */
  /** Authenticated facts, not permission inferred from a matching userId. */
  readonly ownerAuthProvenance?: OwnerAuthProvenance;
  readonly toolExecutionPolicy?: ToolExecutionPolicy;
  /** Exact authenticated invocation origin; never substituted with a typed-wait source. */
  readonly originTriggerMessageId?: string;
  /** Host-verified A2A trigger for legacy invocations without an explicit origin. */
  readonly a2aTriggerMessageId?: string;
  readonly source?: {
    readonly kind: 'primary' | 'adopted_hold';
    readonly sourceMessageId: string;
    readonly holdTaskId?: string;
  };
  /** Recheck the local activation and invoking turn after asynchronous provider work. */
  assertCurrent(): Promise<void>;
  /** Immediate request/native-action lifetime fence, issued only by Host. */
  assertWriteCurrent?(): void;
  /** Host-only turn/activation fence; never reads inventory or crosses the package ABI. */
  assertInvocationCurrent?(): Promise<void>;
}

const calls = new AsyncLocalStorage<{ instanceId: string; context: PluginCallContext }>();
export function currentPluginCallContext(instanceId: string | undefined): PluginCallContext | undefined {
  const call = calls.getStore();
  return call?.instanceId === instanceId ? call?.context : undefined;
}
export function withPluginCallContext<T>(
  instanceId: string,
  context: PluginCallContext,
  run: () => Promise<T>,
): Promise<T> {
  return withoutOwnerOperationContext(() =>
    withoutPluginOwnerRequestContext(() => calls.run({ instanceId, context }, run)),
  );
}

/** A verifier never inherits native or HTTP business authority. */
export function withoutPluginCallContext<T>(run: () => Promise<T>): Promise<T> {
  return withoutOwnerOperationContext(() => withoutPluginOwnerRequestContext(() => calls.exit(run)));
}
