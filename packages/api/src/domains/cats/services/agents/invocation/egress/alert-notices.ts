import type { InvocationEgressAlert } from '@cat-cafe/shared';
import { createModuleLogger } from '../../../../../../infrastructure/logger.js';

const log = createModuleLogger('invocation-egress');

const FIRST_RETRY_MS = 3_000;
const MAX_RETRY_MS = 60_000;
/** About half an hour of trying (3s doubling to a minute) before giving up on a dead message store. */
const MAX_FAILURES = 30;

export interface EgressAlertEvent {
  invocationId: string;
  catId: string;
  threadId: string;
  userId: string;
  alert: InvocationEgressAlert;
  /** What the turn sent in the last five minutes when the line was crossed. */
  burstTxBytes: number;
  typicalTxBytes?: number;
}

/** What a turn knows about its notice; the meter owns the object, this class only moves its state. */
export interface NoticeState {
  event: () => EgressAlertEvent | undefined;
  notice: 'none' | 'pending' | 'sending' | 'sent';
  noticeFailures: number;
}

/**
 * F325: one thread notice per turn that crossed a line. Crossing is a fact about the turn; delivery is
 * separate: a failed append is retried on every later reading of the meter and on its own backoff
 * timer, so it is retried also after the turn ended, under the same idempotency key (one message).
 */
export class AlertNotices {
  private readonly pending = new Set<NoticeState>();

  constructor(private readonly notify: (event: EgressAlertEvent) => Promise<void>) {}

  send(state: NoticeState): void {
    const event = state.event();
    if (!event || state.notice !== 'pending') return;
    state.notice = 'sending';
    this.notify(event).then(
      () => {
        state.notice = 'sent';
        this.pending.delete(state);
      },
      (error: unknown) => {
        state.notice = 'pending';
        state.noticeFailures += 1;
        if (state.noticeFailures === 1) {
          log.warn({ err: error, invocationId: event.invocationId }, 'egress alert notice failed; will retry');
        }
        if (state.noticeFailures >= MAX_FAILURES) {
          this.pending.delete(state);
          log.warn({ invocationId: event.invocationId }, 'egress alert notice given up after repeated failures');
          return;
        }
        this.pending.add(state);
        const delay = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (state.noticeFailures - 1));
        setTimeout(() => this.send(state), delay).unref();
      },
    );
  }

  retryPending(): void {
    for (const state of this.pending) this.send(state);
  }
}
