import type { CatId, CliDiagnostics, CliErrorReasonCode } from '@cat-cafe/shared';
import { buildCliDiagnostics } from '../../../../../../../utils/cli-diagnostics.js';
import type { AgentMessage } from '../../../../types.js';
import type { AgyStreamJsonEvent } from '../../agy-stream-json-parser.js';
import {
  type AgyCommittedOutput,
  type AgyCommittedProblem,
  agyNativeStepStorePath,
  readAgyCommittedBatch,
} from './agy-native-step-store.js';

const RECOVERY_INTERVAL_MS = 500;
type NativeStep = Extract<AgyStreamJsonEvent, { kind: 'step' }>;
export type AgyRecoveredReply = Extract<AgyCommittedOutput, { kind: 'reply' }>;
export type AgyRecoveredTool = Extract<AgyCommittedOutput, { kind: 'tool' }>;

interface RecoveredOutput {
  readonly replies: AgyRecoveredReply[];
  readonly tools: AgyRecoveredTool[];
  readonly notices: AgentMessage[];
  failure?: CliDiagnostics;
}

/** Presentation from the owned native turn while an earlier stdout step is still open. */
export class AgyNativeOutputRecovery {
  private readonly path: string | undefined;
  private readonly openTools = new Set<number>();
  private readonly reportedTools = new Set<number>();
  private pendingTools = new Set<number>();
  private inputIndex: number | undefined;
  private cursor = -1;
  private reportedProblem: string | undefined;

  constructor(
    profileHome: string,
    private readonly sessionId: string,
    private readonly debugRef: CliDiagnostics['debugRef'],
  ) {
    this.path = agyNativeStepStorePath(profileHome, sessionId);
  }

  get watching(): boolean {
    return this.path !== undefined && (this.openTools.size > 0 || this.pendingTools.size > 0);
  }

  observe(event: NativeStep): void {
    if (this.inputIndex === undefined) {
      if (event.stepType === 'user_input' && event.state === 'DONE') {
        this.inputIndex = event.stepIndex;
        this.cursor = event.stepIndex;
      }
      return;
    }
    if (event.stepIndex <= this.inputIndex) return;
    if (event.stepType === 'tool') {
      if (event.state === 'ACTIVE') {
        if (this.openTools.size === 0) {
          this.cursor = Math.max(this.cursor, event.stepIndex - 1);
          this.reportedProblem = undefined;
        }
        this.openTools.add(event.stepIndex);
        return;
      }
      if (event.state === 'DONE' || event.state === 'ERROR') {
        this.openTools.delete(event.stepIndex);
        this.pendingTools.delete(event.stepIndex);
      }
    }
    if (this.openTools.size === 0) this.cursor = Math.max(this.cursor, event.stepIndex);
  }

  nextTurn(): void {
    this.inputIndex = undefined;
    this.cursor = -1;
    this.openTools.clear();
    this.pendingTools.clear();
    this.reportedTools.clear();
    this.reportedProblem = undefined;
  }

  async read(catId: CatId): Promise<RecoveredOutput> {
    const recovered: RecoveredOutput = { replies: [], tools: [], notices: [] };
    const input = this.inputIndex;
    if (!this.path || input === undefined) return recovered;
    const batch = await readAgyCommittedBatch(this.path, this.sessionId, {
      inputIndex: input,
      cursor: this.cursor,
      openTools: this.openTools,
      pendingTools: this.pendingTools,
    });
    if (!batch) return recovered;
    this.cursor = batch.cursor;
    this.pendingTools = batch.pendingTools;
    if (batch.failure) {
      recovered.failure = buildCliDiagnostics({ rawText: batch.failure.error, debugRef: this.debugRef });
    }
    for (const event of batch.output) {
      if (event.kind === 'reply') {
        recovered.replies.push(event);
      } else if (event.kind === 'tool') {
        if (this.reportedTools.has(event.stepIndex)) continue;
        this.reportedTools.add(event.stepIndex);
        recovered.tools.push(event);
      } else if (event.stepIndex !== batch.failure?.stepIndex) {
        const diagnostics = buildCliDiagnostics({ rawText: event.error, debugRef: this.debugRef });
        const notice = this.recoverProblem(catId, input, event, diagnostics.reasonCode);
        if (notice) recovered.notices.push(notice);
      }
    }
    return recovered;
  }

  private recoverProblem(
    catId: CatId,
    input: number,
    event: AgyCommittedProblem,
    reason: CliErrorReasonCode | undefined,
  ): AgentMessage | undefined {
    if (!event.terminal && !reason) return undefined;
    const key = `${reason}:${event.terminal}`;
    if (key === this.reportedProblem) return undefined;
    this.reportedProblem = key;
    const timestamp = Date.now();
    const quota = reason === 'quota_exceeded';
    const code = event.statusCode ?? (quota && /\b429\b/.test(event.error) ? 429 : undefined);
    const label = quota ? 'API 配额超限' : '上游执行出错';
    const problem = `${label}${code ? `（${code}）` : ''}`;
    const message = event.terminal
      ? `AGY 本次执行失败：${problem}。仍在等待工具回执。`
      : `AGY ${problem}，正在等待本回合结果。`;
    return {
      type: 'system_info',
      catId,
      timestamp,
      content: JSON.stringify({ type: 'warning', presentation: 'user_action_required', message }),
      semanticEvent: {
        v: 1,
        id: `${this.sessionId}:${input}:${event.stepIndex}:recovered-error`,
        kind: 'warning',
        occurredAt: timestamp,
        provenance: { provider: 'google', carrier: 'native', nativeType: 'local_step_error' },
        category: 'warning',
        severity: 'warning',
        message,
      },
    };
  }
}

/** Share one pending carrier read between ticks, including for an indefinitely blocked tool. */
export async function* pollAgyNativeOutput<T>(
  source: AsyncIterable<T>,
  watching: () => boolean,
  closeSource: () => void,
): AsyncGenerator<T | 'recovery_tick'> {
  const iterator = source[Symbol.asyncIterator]();
  let settled: { item: IteratorResult<T> } | { error: unknown } | undefined;
  let wake: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  try {
    for (;;) {
      pending ??= iterator.next().then(
        (item) => {
          settled = { item };
          wake?.();
        },
        (error: unknown) => {
          settled = { error };
          wake?.();
        },
      );
      if (!settled) {
        await new Promise<void>((resolve) => {
          const timer = watching() ? setTimeout(() => wake?.(), RECOVERY_INTERVAL_MS) : undefined;
          wake = () => {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          };
        });
      }
      if (!settled) {
        yield 'recovery_tick';
        continue;
      }
      const result: { item: IteratorResult<T> } | { error: unknown } = settled;
      pending = undefined;
      settled = undefined;
      if ('error' in result) throw result.error;
      if (result.item.done) return;
      yield result.item.value;
    }
  } finally {
    if (pending) closeSource();
    await iterator.return?.();
  }
}
