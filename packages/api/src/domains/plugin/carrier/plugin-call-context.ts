import { AsyncLocalStorage } from 'node:async_hooks';
import type { OwnerAuthProvenance } from '../../cats/services/agents/invocation/owner-auth-provenance.js';
import type { ExplicitPostProducer } from '../../cats/services/stores/message-content/message-rich-attachment.js';
import type { ToolExecutionPolicy } from '../../cats/services/types.js';
import { withoutOwnerOperationContext } from './plugin-owner-operation-context.js';
import { withoutPluginOwnerRequestContext } from './plugin-owner-request-context.js';

export { currentPluginOwnerRequestContext } from './plugin-owner-request-context.js';

/** Host-verified caller metadata, separate from the package's business input. */
export interface PluginCallContext {
  readonly catId: string;
  readonly threadId: string;
  readonly userId: string;
  readonly invocationId: string;
  /** Host-authenticated explicit-post producer for a callback without a turn. */
  readonly explicitPostProducer?: ExplicitPostProducer;
  /** Lifetime of the authenticated Host request, also enforced inside Host calls. */
  readonly signal?: AbortSignal;
  /** Opening contributions may read their already loaded local projection only. */
  readonly readOnlyOpening?: true;
  /** Source projections for a public reply must exclude scoped content. */
  readonly publicReply?: boolean;
  readonly browserAuthority?: 'session' | 'confirmed';
  readonly browserActionBinding?: {
    readonly sessionBindingDigest: string;
    readonly csrfVerificationDigest: string;
  };
  /** Host-issued conversation grant, bound to the authenticated user and request. */
  readonly conversationRead?: {
    readonly threadId?: string;
    readonly userId?: string;
    /** Read exact originally public sources in this user's other accessible threads. */
    readonly inspectOwnerHistory?: true;
  };
  /** Exact managed channel authorized by this Host-owned request. */
  readonly managedThreadChannel?: string;
  /** Latest invocation as determined by the verified callback registry. */
  readonly invocationLatest?: boolean;
  /** Current owner presentation label, when the calling Host surface supplies it. */
  readonly ownerDisplayName?: string;
  /** Authenticated direct-local owner access to private memory files. */
  readonly memoryPrivateOwnerAccess?: boolean;
  /** Exact normalized query and cancellation bound by a Host memory search caller. */
  readonly memorySearch?: { readonly query: string; readonly signal?: AbortSignal };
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
  /** Exact source checked by the authenticated transport for this request. */
  readonly acceptedSource?: { readonly threadId: string; readonly messageId: string };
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
