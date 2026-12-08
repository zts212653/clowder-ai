import type { CliDiagnostics } from '@cat-cafe/shared';
import {
  buildCliDiagnostics,
  classifyCliError,
  extractUpstreamRequestId,
} from '../../../../../utils/cli-diagnostics.js';
import { sanitizeCliStderr } from '../../../../../utils/sanitize-cli-stderr.js';

const MAX_CAUSE_CHARS = 1500;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One cause for the current failed retry episode, never a session-wide error history. */
export class CodexErrorEvidence {
  private cause = '';
  private requestId: string | undefined;

  reset(): void {
    this.cause = '';
    this.requestId = undefined;
  }

  observeError(value: unknown): void {
    const error = record(value);
    const text = [error?.message, error?.additionalDetails]
      .filter((part): part is string => typeof part === 'string')
      .join('\n');
    const requestId = extractUpstreamRequestId(text);
    const sanitized = sanitizeCliStderr(text);
    const reason = classifyCliError(sanitized);
    if (reason && reason !== 'stream_disconnected') {
      this.cause = sanitized.slice(0, MAX_CAUSE_CHARS);
      this.requestId = requestId;
    } else if (requestId) this.requestId = requestId;
  }

  diagnostics(error: unknown, debugRef: CliDiagnostics['debugRef'], exposure?: 'classify-only'): CliDiagnostics {
    const native = record(error);
    const message =
      error instanceof Error ? error.message : typeof native?.message === 'string' ? native.message : String(error);
    const terminalError =
      typeof native?.additionalDetails === 'string' && native.additionalDetails
        ? message + '\n' + native.additionalDetails
        : message;
    const terminalReason = classifyCliError(terminalError);
    const usePriorCause =
      terminalReason === 'stream_disconnected' ||
      (terminalReason === undefined && message === 'Codex app-server request failed');
    const rawText = [
      sanitizeCliStderr(terminalError).slice(0, MAX_CAUSE_CHARS),
      ...(usePriorCause && this.cause ? [this.cause] : []),
    ].join('\n');
    const requestId = extractUpstreamRequestId(terminalError) ?? (usePriorCause ? this.requestId : undefined);
    return buildCliDiagnostics({
      rawText,
      ...(exposure === 'classify-only' ? { safeExcerptRawText: '' } : {}),
      debugRef: { ...debugRef, ...(requestId ? { upstreamRequestId: requestId } : {}) },
    });
  }
}
