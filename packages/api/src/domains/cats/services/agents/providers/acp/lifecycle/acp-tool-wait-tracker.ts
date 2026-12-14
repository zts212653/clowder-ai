/**
 * Shared ACP tool/interaction/wait tracker for stdio and HTTP-stream clients (#1418).
 *
 * Tracks active tool calls, Host-synthesized permission waits, pending interactions,
 * and neutral paired background waits by ID where available so vendor/lifecycle
 * notifications (`hook_execution`, `_vendor/...`, thought chunks) never implicitly
 * settle unrelated active work.
 *
 * Client-specific background task semantics (e.g. vendor notifications) must be
 * mapped into neutral paired `wait_started` / `wait_ended` events at the adapter
 * boundary rather than hardcoded here.
 */

export type AcpIdleWaitKind = 'idle' | 'tool_wait';

const TERMINAL_TOOL_STATUSES = new Set([
  'completed',
  'complete',
  'failed',
  'fail',
  'error',
  'cancelled',
  'canceled',
  'denied',
  'rejected',
  'done',
  'succeeded',
]);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function extractToolCallId(inner: Record<string, unknown>): string | undefined {
  return (
    nonEmptyString(inner.toolCallId) ??
    nonEmptyString(inner.tool_call_id) ??
    nonEmptyString(inner.callId) ??
    nonEmptyString(inner.id)
  );
}

function extractWaitKey(inner: Record<string, unknown>): string | undefined {
  return (
    nonEmptyString(inner.requestId) ??
    nonEmptyString(inner.waitId) ??
    nonEmptyString(inner.interactionId) ??
    nonEmptyString(inner.toolCallId) ??
    nonEmptyString(inner.id)
  );
}

function isTerminalToolStatus(status: unknown): boolean {
  const normalized = nonEmptyString(status)?.toLowerCase();
  return normalized ? TERMINAL_TOOL_STATUSES.has(normalized) : false;
}

/**
 * JSON-RPC / ACP vendor-extension notifications start with `_` (e.g. `_x.ai/queue/changed`).
 * They are internal provider activity and must never log raw payload bodies or clear tool state.
 */
export function isVendorInternalNotification(method: unknown): boolean {
  return typeof method === 'string' && method.startsWith('_');
}

class KeyedWaitSet {
  private readonly ids = new Set<string>();
  private anonymousCount = 0;

  start(id: string | undefined): void {
    if (id) this.ids.add(id);
    else this.anonymousCount += 1;
  }

  end(id: string | undefined): void {
    if (id) {
      this.ids.delete(id);
    } else if (this.anonymousCount > 0) {
      this.anonymousCount -= 1;
    }
  }

  clearAnonymous(): void {
    this.anonymousCount = 0;
  }

  get size(): number {
    return this.ids.size + this.anonymousCount;
  }
}

export class AcpToolWaitTracker {
  private readonly tools = new KeyedWaitSet();
  private readonly permissions = new KeyedWaitSet();
  private readonly interactions = new KeyedWaitSet();
  private readonly backgroundWaits = new KeyedWaitSet();

  isWaiting(): boolean {
    return (
      this.tools.size > 0 || this.permissions.size > 0 || this.interactions.size > 0 || this.backgroundWaits.size > 0
    );
  }

  waitKind(): AcpIdleWaitKind {
    return this.isWaiting() ? 'tool_wait' : 'idle';
  }

  activeToolCount(): number {
    return this.tools.size;
  }

  observe(inner: Record<string, unknown>, method?: string): void {
    if (isVendorInternalNotification(method)) return;

    const updateType = nonEmptyString(inner.sessionUpdate);
    if (!updateType) return;

    const toolCallId = extractToolCallId(inner);
    const waitKey = extractWaitKey(inner);
    switch (updateType) {
      case 'tool_call':
        if (isTerminalToolStatus(inner.status)) this.tools.end(toolCallId);
        else this.tools.start(toolCallId);
        return;
      case 'tool_call_update':
        if (isTerminalToolStatus(inner.status)) this.tools.end(toolCallId);
        return;
      case 'permission_pending':
        this.permissions.start(waitKey);
        return;
      case 'permission_resolved':
        this.permissions.end(waitKey);
        return;
      case 'pending_interaction':
        this.interactions.start(waitKey);
        return;
      case 'interaction_resolved':
        this.interactions.end(waitKey);
        return;
      case 'wait_started':
        this.backgroundWaits.start(waitKey);
        return;
      case 'wait_ended':
        this.backgroundWaits.end(waitKey);
        return;
      case 'agent_message_chunk':
        // Legacy ACP agents that emit ID-less `tool_call` (or notification-only
        // `permission_pending` with no request ID) signal completion by streaming
        // ordinary assistant text. Explicitly keyed tools, permissions, interactions,
        // and paired background waits stay active until their own terminal event.
        this.tools.clearAnonymous();
        this.permissions.clearAnonymous();
        return;
      default:
        // `hook_execution`, `agent_thought_chunk`, and unknown/vendor lifecycle
        // notifications must not implicitly settle active waits.
        return;
    }
  }
}
