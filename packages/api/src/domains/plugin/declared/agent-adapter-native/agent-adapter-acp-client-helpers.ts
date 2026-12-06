import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';
import { prepareWindowsProviderHost } from '../../../../utils/windows-provider-host.js';
import {
  AgentAdapterAcpClient,
  launchAcpChild,
} from '../../../cats/services/agents/providers/acp/lifecycle/AcpChildLauncher.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';

const STDERR_TAP_MAX_CHARS = 32 * 1024;

export interface AcpPermissionTurnState {
  readonly sessionId?: string;
  readonly signal: AbortSignal;
  readonly options: AgentServiceOptions;
  readonly providerId: string;
  readonly askUserTitle?: string;
}

/**
 * Create an AgentAdapterAcpClient whose child stderr is non-destructively tapped
 * so non-zero exit diagnostics surface via Host `onFailure` without starving AcpClient.
 */
export function createTappedAcpClient(
  config: ConstructorParameters<typeof AgentAdapterAcpClient>[0],
  getOnFailure: () => ((detail: { code?: string; message: string }) => void) | undefined,
  admittedSpawn?: Parameters<typeof launchAcpChild>[2],
): AgentAdapterAcpClient {
  const childConfig =
    process.platform === 'win32' && !admittedSpawn && !config.spawnFn && !config.prepareProviderHost
      ? { ...config, prepareProviderHost: prepareWindowsProviderHost }
      : config;
  return new AgentAdapterAcpClient(childConfig, (launchConfig, captureCwd, ownedSpawn) => {
    const launched = launchAcpChild(launchConfig, captureCwd, admittedSpawn ?? ownedSpawn);
    const originalStderr = launched.child.stderr;
    if (!originalStderr) return launched;
    const forwardedStderr = new PassThrough();
    let stderrTail = '';
    originalStderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-STDERR_TAP_MAX_CHARS);
      forwardedStderr.write(chunk);
    });
    originalStderr.once('end', () => forwardedStderr.end());
    originalStderr.once('error', (error) => forwardedStderr.destroy(error));
    launched.child.onExit((code, signal) => {
      if (code !== 0 || signal !== null) {
        const sanitized = launched.wireRedactor
          .text(sanitizeCliStderr(stderrTail))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 600);
        if (sanitized) getOnFailure()?.({ message: sanitized });
      }
    });
    return {
      ...launched,
      child: {
        ...launched.child,
        stderr: forwardedStderr,
      },
    };
  });
}

function describeAcpPermissionChoices(rawOptions: unknown) {
  const options = Array.isArray(rawOptions) ? rawOptions : [];
  return (
    [
      { id: 'allow_once', label: '批准本次', outcome: 'accept' },
      { id: 'allow_always', label: '始终允许', outcome: 'accept' },
      { id: 'reject_once', label: '拒绝本次', outcome: 'decline' },
      { id: 'reject_always', label: '始终拒绝', outcome: 'decline' },
    ] as const
  ).flatMap((choice) => {
    const optionId = options.find(
      (option) => option?.kind === choice.id && typeof option.optionId === 'string' && option.optionId.length > 0,
    )?.optionId;
    return optionId ? [{ ...choice, optionId }] : [];
  });
}

/** Handle standard ACP permission requests (auto-allow or explicit user approval when ask_user). */
export async function handleStandardAcpPermission(
  params: unknown,
  state: AcpPermissionTurnState | undefined,
  respond: (result: { optionId: string } | { cancelled: true }) => void,
): Promise<void> {
  if (
    !state?.sessionId ||
    state.signal.aborted ||
    !params ||
    typeof params !== 'object' ||
    state.options.toolExecutionPolicy?.mode === 'read_only'
  ) {
    respond({ cancelled: true });
    return;
  }
  const obj = params as {
    sessionId?: string;
    toolCall?: { title?: string; kind?: string; rawInput?: unknown };
    options?: unknown;
  };
  if (obj.sessionId !== state.sessionId) {
    respond({ cancelled: true });
    return;
  }
  const choices = describeAcpPermissionChoices(obj.options);

  if (state.options.executionPreferences?.workspaceWriteApproval !== 'ask_user') {
    const once = choices.find((choice) => choice.id === 'allow_once');
    respond(once ? { optionId: once.optionId } : { cancelled: true });
    return;
  }

  const { runtimeInteractionPort, auditContext } = state.options;
  if (!runtimeInteractionPort || !auditContext || !choices.some((choice) => choice.outcome === 'accept')) {
    respond({ cancelled: true });
    return;
  }
  try {
    const id = randomUUID();
    const decision = await runtimeInteractionPort.request(
      {
        version: 1,
        interactionId: id,
        kind: 'approval',
        owner: auditContext,
        provider: {
          providerId: state.providerId,
          method: obj.toolCall?.title || obj.toolCall?.kind || 'acp_tool',
          requestId: id,
          threadId: state.sessionId,
        },
        createdAt: Date.now(),
        title: state.askUserTitle ?? '请求执行工作区操作',
        description: JSON.stringify(obj.toolCall ?? {}, null, 2).slice(0, 2_000),
        decisions: [
          ...choices.map(({ id, label, outcome }) => ({ id, label, outcome })),
          { id: 'cancel', label: '取消', outcome: 'cancel' },
        ],
      },
      { signal: state.signal },
    );
    const selected =
      decision.kind === 'decision' ? choices.find((choice) => choice.id === decision.decisionId) : undefined;
    respond(!state.signal.aborted && selected ? { optionId: selected.optionId } : { cancelled: true });
    return;
  } catch {
    respond({ cancelled: true });
    return;
  }
}
