import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';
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
  return new AgentAdapterAcpClient(config, (launchConfig, captureCwd) => {
    const launched = launchAcpChild(launchConfig, captureCwd, admittedSpawn);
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
        const sanitized = sanitizeCliStderr(stderrTail).replace(/\s+/g, ' ').trim().slice(0, 600);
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

/** Handle standard ACP permission requests (auto-allow or explicit user approval when ask_user). */
export async function handleStandardAcpPermission(
  params: unknown,
  state: AcpPermissionTurnState | undefined,
  respond: (result: { optionId: string } | { cancelled: true }) => void,
): Promise<void> {
  if (!state || state.signal.aborted || !params || typeof params !== 'object') {
    respond({ cancelled: true });
    return;
  }
  const obj = params as {
    sessionId?: string;
    toolCall?: { title?: string; kind?: string; rawInput?: unknown };
    options?: Array<{ kind?: string; optionId?: string }>;
  };
  if (
    !state.sessionId ||
    obj.sessionId !== state.sessionId ||
    state.options.toolExecutionPolicy?.mode === 'read_only'
  ) {
    respond({ cancelled: true });
    return;
  }
  const options = Array.isArray(obj.options) ? obj.options : [];
  const allowOption =
    options.find((opt) => opt.kind === 'allow_always' && typeof opt.optionId === 'string') ??
    options.find((opt) => opt.kind === 'allow_once' && typeof opt.optionId === 'string') ??
    options.find((opt) => opt.kind?.startsWith('allow') && typeof opt.optionId === 'string');
  if (!allowOption?.optionId) {
    respond({ cancelled: true });
    return;
  }

  if (state.options.executionPreferences?.workspaceWriteApproval === 'ask_user') {
    const { runtimeInteractionPort, auditContext } = state.options;
    if (!runtimeInteractionPort || !auditContext) {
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
            { id: 'allow', label: '批准', outcome: 'accept' },
            { id: 'deny', label: '拒绝', outcome: 'decline' },
          ],
        },
        { signal: state.signal },
      );
      respond(
        !state.signal.aborted && decision.kind === 'decision' && decision.decisionId === 'allow'
          ? { optionId: allowOption.optionId }
          : { cancelled: true },
      );
      return;
    } catch {
      respond({ cancelled: true });
      return;
    }
  }
  respond({ optionId: allowOption.optionId });
}
