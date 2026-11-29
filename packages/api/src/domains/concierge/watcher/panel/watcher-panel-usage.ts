import { type WatcherUsage, watcherUsageSchema } from '@cat-cafe/shared';
import type { ITurnExecutionStore } from '../../../cats/services/stores/ports/TurnExecutionStore.js';
import type { AgentMessage, MessageMetadata, TokenUsage } from '../../../cats/services/types.js';

function projectUsage(
  usage: TokenUsage,
  metadata: MessageMetadata | undefined,
  at: number,
  basis: WatcherUsage['basis'],
): WatcherUsage {
  const account = metadata?.executionAccount ?? usage.executionAccount;
  return watcherUsageSchema.parse({
    reportedAt: at,
    basis,
    ...Object.fromEntries(
      [
        'inputTokens',
        'outputTokens',
        'cacheReadTokens',
        'cacheCreationTokens',
        'costUsd',
        'costEstimated',
        'quotaSnapshots',
        'codexHomeRef',
        'partialFields',
        'cacheRatioEligible',
      ].flatMap((key) => (usage[key as keyof TokenUsage] === undefined ? [] : [[key, usage[key as keyof TokenUsage]]])),
    ),
    ...(metadata ? { provider: metadata.provider, model: metadata.model } : {}),
    ...(account
      ? { accountRef: account.accountRef, accountRevision: account.accountRevision, authType: account.authType }
      : {}),
    ...(metadata?.usage?.codexHomeRef ? { codexHomeRef: metadata.usage.codexHomeRef } : {}),
  });
}

/** Observations survive provider errors. Terminal totals are metadata, never a second daily charge. */
export class WatcherPanelUsageRecorder {
  private observations = new Set<string>();
  private metadata: MessageMetadata | undefined;
  private usage: TokenUsage | undefined;
  private completed = false;
  constructor(
    private readonly executions: Pick<ITurnExecutionStore, 'recordWatcherModelAttempt' | 'recordWatcherUsage'>,
    private readonly invocationId: string,
    private readonly attemptId: string,
    private readonly startedAt: number,
  ) {}
  async observe(message: AgentMessage): Promise<void> {
    if (message.type === 'done') this.completed = true;
    if (message.metadata) {
      this.metadata = { ...this.metadata, ...message.metadata };
      if (message.metadata.usage) this.usage = message.metadata.usage;
    }
    const observation = message.usageObservation;
    if (!observation || this.observations.has(observation.observationId)) return;
    const usage = projectUsage(observation.usage, this.metadata, observation.observedAt, 'native_usage');
    if (
      !(await this.executions.recordWatcherModelAttempt(
        this.invocationId,
        observation.observationId,
        observation.observedAt,
        usage,
      ))
    )
      throw new Error('watcher_panel_usage_not_durable');
    this.observations.add(observation.observationId);
  }
  async finish(): Promise<void> {
    const usage = this.usage ? projectUsage(this.usage, this.metadata, Date.now(), 'provider_attempt') : undefined;
    if (
      !this.observations.size &&
      !(await this.executions.recordWatcherModelAttempt(this.invocationId, this.attemptId, this.startedAt, usage))
    )
      throw new Error('watcher_panel_attempt_not_durable');
    if (
      this.observations.size &&
      !this.completed &&
      !(await this.executions.recordWatcherModelAttempt(this.invocationId, `${this.attemptId}:unsettled`, Date.now()))
    )
      throw new Error('watcher_panel_usage_gap_not_durable');
    if (usage && !(await this.executions.recordWatcherUsage(this.invocationId, usage)))
      throw new Error('watcher_panel_usage_total_not_durable');
  }
}
