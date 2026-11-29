import { catRegistry, type SessionRecord, type TurnExecutionRecord } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../../../../config/account-resolver.js';
import { captureCodexLaunchPolicy } from '../../../../config/codex-cli.js';
import { resolveActiveProjectRoot } from '../../../../utils/active-project-root.js';
import { assertToolExecutionPolicySupported } from '../../../cats/services/agents/invocation/tool-execution-policy.js';
import { captureInvocationL0Input } from '../../../cats/services/agents/providers/l0-input-capture.js';
import { watcherPanelSessionChainKey } from '../../../cats/services/session/session-scope.js';
import type { ITurnExecutionStore } from '../../../cats/services/stores/ports/TurnExecutionStore.js';
import { watcherProviderLaunch } from '../watcher-authority.js';
import { watcherPanelContext } from './watcher-panel-context.js';
import type {
  WatcherPanelMemberInput,
  WatcherPanelMemberOwners,
  WatcherPanelMemberResult,
} from './watcher-panel-member-types.js';
import { watcherPanelTerminalOutcome } from './watcher-panel-outcomes.js';
import { watcherPanelToolPolicy } from './watcher-panel-policy.js';
import { watcherPanelPrompt } from './watcher-panel-prompt.js';
import { prepareWatcherSessionSealing, type WatcherSealingReset } from './watcher-panel-sealing.js';
import {
  consumeWatcherPanelMemberAttempt,
  shouldSealWatcherResumeFailure,
  type WatcherActionCounts,
} from './watcher-panel-session.js';

export type {
  WatcherPanelMemberInput,
  WatcherPanelMemberOwners,
  WatcherPanelMemberResult,
} from './watcher-panel-member-types.js';

const fail = (failure: string, extra: Partial<WatcherPanelMemberResult> = {}): WatcherPanelMemberResult => ({
  ...extra,
  status: 'failed',
  failure: failure.slice(0, 500),
});

function toContextFacts(context: Awaited<ReturnType<typeof watcherPanelContext>>) {
  return {
    mode: context.mode,
    messageCount: context.messageCount,
    truncated: context.truncated,
    ...(context.firstMessageId ? { firstMessageId: context.firstMessageId } : {}),
  };
}

export async function runWatcherPanelMember(
  owners: WatcherPanelMemberOwners,
  input: WatcherPanelMemberInput,
): Promise<WatcherPanelMemberResult> {
  const { round, source, catId } = input;
  const catConfig = catRegistry.tryGet(catId)?.config;
  if (!catConfig) return fail('watcher_panel_member_unsupported');
  const base = owners.service(catId);
  if (!base) return fail('watcher_panel_member_service_unavailable');
  const service = base.forInvocation?.() ?? base;
  if (service.watcherMemberCapability?.().supported !== true) return fail('watcher_panel_member_unsupported');
  let session: SessionRecord | undefined;
  let invocationId: string | undefined;
  let outcome: WatcherPanelMemberResult | undefined;
  let contextInputTokens: number | null = null;
  let contextInputError: string | undefined;
  let sealingReset: WatcherSealingReset | undefined;
  try {
    const toolExecutionPolicy = watcherPanelToolPolicy();
    assertToolExecutionPolicySupported(service, toolExecutionPolicy);
    let accountSelection: { accountRef: string; authType: 'oauth' | 'api_key' } | undefined;
    if (input.accountRef) {
      const account = resolveByAccountRef(resolveActiveProjectRoot(process.cwd()), input.accountRef);
      if (!account) return fail(`watcher_panel_account_unavailable:${input.accountRef}`);
      accountSelection = { accountRef: input.accountRef, authType: account.authType };
    }
    const chainKey = watcherPanelSessionChainKey(round.userId, catId, round.threadId);
    session = await owners.sessions.getOrCreateActive({
      userId: round.userId,
      catId: catConfig.id,
      threadId: round.threadId,
      sessionPurpose: 'watcher',
      chainKey,
    });
    const sealing = await prepareWatcherSessionSealing(
      owners.sessions,
      session,
      input.sealing,
      input.previous?.sessionId === session.id ? input.previous.contextInputTokens : undefined,
    );
    session = sealing.session;
    sealingReset = sealing.reset;
    let resume = session.cliSessionId;
    let context = await watcherPanelContext({
      messages: owners.messages,
      userId: round.userId,
      threadId: round.threadId,
      cutoffAt: round.cutoffAt,
      ...(resume && input.previous?.sessionId === session.id
        ? { since: { at: input.previous.cutoffAt, settledReplyIds: input.previous.settledReplyIds } }
        : {}),
      signal: input.signal,
      onOriginals: input.onContext,
    });
    let contextFacts = toContextFacts(context);
    const sourceAuth = await owners.registry.peekRecord(source.invocationId);
    // The read guard recognises observer reads by this exact parent, so a member's thread reads never
    // advance its own working delivery cursor or consume queued bodies addressed to it as a worker.
    const parentInvocationId = `watcher-panel:${round.roundId}:${catId}`;
    const auth = await owners.registry.create(
      round.userId,
      catConfig.id,
      round.threadId,
      parentInvocationId,
      undefined,
      toolExecutionPolicy,
      input.cutoff.id,
      sourceAuth?.ownerAuthProvenance ?? 'unknown',
    );
    invocationId = auth.invocationId;
    input.onAdmitted?.(invocationId);
    const created = await owners.executions.createRunning({
      invocationId,
      parentInvocationId,
      userId: round.userId,
      threadId: round.threadId,
      catId: catConfig.id,
      executionKind: 'watcher',
      outputFence: 'open',
      startedAt: Date.now(),
      providerLifecycleTracked: true,
      causal: {
        watcherSourceInvocationId: source.invocationId,
        watcherPanelRoundId: round.roundId,
        triggerMessageId: input.cutoff.id,
      },
    });
    if (created.outcome !== 'created') throw new Error('watcher_panel_execution_not_admitted');
    const scopeEnv: Record<string, string> = {
      CAT_CAFE_API_URL: owners.apiUrl,
      CAT_CAFE_EXECUTION_ID: parentInvocationId,
      CAT_CAFE_INVOCATION_ID: invocationId,
      CAT_CAFE_CALLBACK_TOKEN: auth.callbackToken,
      CAT_CAFE_USER_ID: round.userId,
      CAT_CAFE_CAT_ID: catId,
      CAT_CAFE_THREAD_ID: round.threadId,
    };
    const { workspace, binding, callbackEnv, providerOptions } = await watcherProviderLaunch(
      owners.threads,
      catConfig.id,
      source,
      scopeEnv,
      input.signal,
      accountSelection,
      service,
    );
    const frozenL0Input = captureInvocationL0Input({ catId, catConfig, userId: round.userId });
    const buildPrompt = (ctx: typeof context) =>
      watcherPanelPrompt({
        threadId: round.threadId,
        ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
        workerCatId: round.workerCatId,
        cutoffMessageId: input.cutoff.id,
        cutoffAt: round.cutoffAt,
        context: ctx,
        ...(round.quiet ? { quiet: round.quiet } : {}),
        guidance: input.guidance,
      });
    input.signal.throwIfAborted();
    const actions: WatcherActionCounts = { proposed: 0, broughtToDesk: 0, remembered: 0 };
    const pending = new Map<string, keyof WatcherActionCounts>();
    const baseOptions = {
      invocationId,
      workingDirectory: workspace.workingDirectory,
      callbackEnv,
      frozenL0Input,
      accountEnv: binding.accountEnv,
      executionPreferences: binding.executionPreferences,
      ...providerOptions,
      ...(binding.resolvedAccount?.claude ? { claudeTokenAccount: true } : {}),
      ...(binding.resolvedAccount?.agy ? { agyAccount: binding.resolvedAccount.agy } : {}),
      toolExecutionPolicy,
      codexLaunchPolicy: {
        ...captureCodexLaunchPolicy(),
        sandboxMode: 'read-only' as const,
        approvalPolicy: 'never' as const,
      },
      ...(binding.codexAccountLaunch ? { codexAccountLaunch: binding.codexAccountLaunch } : {}),
      ...(binding.executionAccount ? { executionAccount: binding.executionAccount } : {}),
      signal: input.signal,
      auditContext: {
        invocationId,
        executionId: parentInvocationId,
        threadId: round.threadId,
        userId: round.userId,
        catId: catConfig.id,
      },
    };
    const syncSession = (updated: SessionRecord) => {
      session = updated;
    };
    const observeInput = (tokens: number | null, error?: string) => {
      contextInputTokens = tokens;
      contextInputError = error;
    };
    const firstSession = session;
    const firstOperation = async () => {
      input.signal.throwIfAborted();
      if (!(await owners.executions.markProviderStarted(auth.invocationId, Date.now())))
        throw new Error('watcher_panel_provider_not_admitted');
      return {
        run: consumeWatcherPanelMemberAttempt({
          service,
          sessions: owners.sessions,
          executions: owners.executions,
          transcript: owners.transcript,
          session: firstSession,
          resume,
          prompt: buildPrompt(context),
          invocationId: auth.invocationId,
          threadId: round.threadId,
          baseOptions,
          actions,
          pending,
          onSessionUpdated: syncSession,
          onContextInput: observeInput,
        }),
      };
    };
    const firstAttempt = await (await (input.launch ? input.launch(firstOperation) : firstOperation())).run;
    session = firstAttempt.session;
    if (firstAttempt.status === 'seal_and_retry') {
      await owners.sessions.update(session.id, { status: 'sealed' });
      session = await owners.sessions.getOrCreateActive({
        userId: round.userId,
        catId: catConfig.id,
        threadId: round.threadId,
        sessionPurpose: 'watcher',
        chainKey,
      });
      resume = undefined;
      if (context.mode !== 'cold') {
        context = await watcherPanelContext({
          messages: owners.messages,
          userId: round.userId,
          threadId: round.threadId,
          cutoffAt: round.cutoffAt,
          signal: input.signal,
          onOriginals: input.onContext,
        });
        contextFacts = toContextFacts(context);
      }
      input.signal.throwIfAborted();
      const retrySession = session;
      const retryOperation = async () => {
        input.signal.throwIfAborted();
        return {
          run: consumeWatcherPanelMemberAttempt({
            service,
            sessions: owners.sessions,
            executions: owners.executions,
            transcript: owners.transcript,
            session: retrySession,
            resume: undefined,
            prompt: buildPrompt(context),
            invocationId: auth.invocationId,
            threadId: round.threadId,
            baseOptions,
            actions,
            pending,
            onSessionUpdated: syncSession,
            onContextInput: observeInput,
          }),
        };
      };
      const retried = await (await (input.launch ? input.launch(retryOperation) : retryOperation())).run;
      session = retried.session;
    }
    outcome = input.signal.aborted
      ? { status: 'interrupted', failure: 'watcher_panel_aborted', actions, context: contextFacts }
      : { status: 'quiet', actions, context: contextFacts };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const persisted = session
      ? ((await Promise.resolve(owners.sessions.get(session.id)).catch(() => null)) ?? session)
      : undefined;
    if (persisted) session = persisted;
    // A vanished or incompatible native history cannot be resumed; seal it so subsequent rounds start fresh.
    if (persisted?.cliSessionId && shouldSealWatcherResumeFailure(error, message))
      await Promise.resolve(owners.sessions.update(persisted.id, { status: 'sealed' })).catch(() => undefined);
    outcome = input.signal.aborted ? { status: 'interrupted', failure: message.slice(0, 500) } : fail(message);
  } finally {
    if (invocationId) {
      const record = await settleWatcherPanelExecution(owners.executions, invocationId, outcome?.status);
      const terminal = record ? watcherPanelTerminalOutcome(record) : undefined;
      if (terminal)
        outcome = {
          ...outcome,
          ...terminal,
          ...(record?.status === 'failed' && outcome?.failure ? { failure: outcome.failure } : {}),
        };
    }
  }
  return {
    ...(outcome ?? fail('watcher_panel_missing_outcome')),
    ...(invocationId ? { invocationId } : {}),
    ...(session ? { sessionId: session.id } : {}),
    ...(sealingReset ? { sealingReset } : {}),
    contextInputTokens,
    ...(contextInputError ? { contextInputError } : {}),
  };
}

/** One terminal per member run; auth follows the canonical execution terminal. */
export async function settleWatcherPanelExecution(
  executions: ITurnExecutionStore,
  invocationId: string,
  status: WatcherPanelMemberResult['status'] | undefined,
): Promise<TurnExecutionRecord | undefined> {
  const now = Date.now();
  const started = (await executions.get(invocationId))?.providerStartedAt !== undefined;
  if (started) await Promise.resolve(executions.recordProviderTeardown(invocationId, now)).catch(() => undefined);
  const terminal = await executions.transitionTerminal(invocationId, {
    status: status === 'quiet' ? 'succeeded' : status === 'interrupted' ? 'canceled' : 'failed',
    endedAt: now,
    terminalReason: `watcher_panel_${status ?? 'failed'}`,
    ...(started ? { providerTeardownAt: now } : {}),
  });
  if (terminal.record)
    await executions.markResponseSettled(
      invocationId,
      terminal.record.responseSettlement ?? { kind: 'no_response', reason: 'tool_only', settledAt: now },
    );
  return terminal.record ?? undefined;
}
