/**
 * Shared ACP tool/background wait tracker for stdio and HTTP-stream clients (#1418).
 *
 * Tracks active tool calls by ID where available so vendor/lifecycle notifications
 * (`hook_execution`, `pending_interaction`, `interaction_resolved`, `task_backgrounded`,
 * `_x.ai/queue/changed`, thought chunks) never implicitly settle unrelated active tools.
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

export class AcpToolWaitTracker {
  private readonly activeToolIds = new Set<string>();
  private anonymousToolCount = 0;
  private pendingInteraction = false;
  private backgroundTaskActive = false;

  isWaiting(): boolean {
    return (
      this.activeToolIds.size > 0 || this.anonymousToolCount > 0 || this.pendingInteraction || this.backgroundTaskActive
    );
  }

  waitKind(): AcpIdleWaitKind {
    return this.isWaiting() ? 'tool_wait' : 'idle';
  }

  activeToolCount(): number {
    return this.activeToolIds.size + this.anonymousToolCount;
  }

  observe(inner: Record<string, unknown>, method?: string): void {
    if (isVendorInternalNotification(method)) return;

    const updateType = nonEmptyString(inner.sessionUpdate);
    if (!updateType) return;

    const toolCallId = extractToolCallId(inner);
    switch (updateType) {
      case 'tool_call':
        this.observeToolCall(toolCallId, inner.status);
        return;
      case 'tool_call_update':
        this.observeToolCallUpdate(toolCallId, inner.status);
        return;
      case 'permission_pending':
      case 'pending_interaction':
        this.pendingInteraction = true;
        return;
      case 'interaction_resolved':
      case 'permission_resolved':
        this.pendingInteraction = false;
        return;
      case 'task_backgrounded':
        this.backgroundTaskActive = true;
        return;
      case 'agent_message_chunk':
        // Legacy ACP agents that emit ID-less `tool_call` without `tool_call_update`
        // signal completion by streaming ordinary assistant text. Explicitly keyed
        // tool calls and background tasks stay pending until their own terminal update.
        this.anonymousToolCount = 0;
        return;
      case 'response_completed':
        this.anonymousToolCount = 0;
        this.pendingInteraction = false;
        if (this.activeToolIds.size === 0) {
          this.backgroundTaskActive = false;
        }
        return;
      default:
        // `hook_execution`, `agent_thought_chunk`, and unknown lifecycle notifications
        // must not implicitly settle active tools or background waits.
        return;
    }
  }

  private observeToolCall(toolCallId: string | undefined, status: unknown): void {
    if (isTerminalToolStatus(status)) {
      this.settleTool(toolCallId);
      return;
    }
    if (toolCallId) {
      this.activeToolIds.add(toolCallId);
    } else {
      this.anonymousToolCount++;
    }
  }

  private observeToolCallUpdate(toolCallId: string | undefined, status: unknown): void {
    if (!isTerminalToolStatus(status)) return;
    this.settleTool(toolCallId);
  }

  private settleTool(toolCallId: string | undefined): void {
    if (toolCallId) {
      this.activeToolIds.delete(toolCallId);
    } else if (this.anonymousToolCount > 0) {
      this.anonymousToolCount--;
    }
  }
}
