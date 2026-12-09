import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { isCliError, isCliTimeout, isLivenessWarning, spawnCli } from '../../../../utils/cli-spawn.js';
import type { CliSpawnOptions } from '../../../../utils/cli-types.js';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';

type NativeRun = NonNullable<AgentAdapterNativeRuntime['run']>;
type ApprovedLaunch = Omit<CliSpawnOptions, 'signal' | 'inheritParentEnv' | 'outputMode'> & {
  redactRecord?: (value: unknown) => unknown;
  redactText?: (text: string) => string;
  onFailure?: (detail: { code?: string; message: string }) => void;
};

function formatCliFailureDetail(
  value: unknown,
  redactRecord?: (value: unknown) => unknown,
  redactText?: (text: string) => string,
): { code?: string; message: string } | undefined {
  if (!isCliError(value) && !isCliTimeout(value)) return undefined;
  const diag = value.cliDiagnostics;
  const summary = diag?.publicSummary?.trim();
  const hint = diag?.publicHint?.trim();
  const excerpt = diag?.safeExcerpt?.trim();
  const genericSummary = !summary || summary === 'CLI 执行失败';
  let text: string;
  if (!genericSummary && excerpt && !excerpt.includes(summary)) text = `${summary}: ${excerpt}`;
  else if (excerpt) text = excerpt;
  else if (!genericSummary && hint) text = `${summary}: ${hint}`;
  else if (summary && summary !== 'CLI 执行失败') text = summary;
  else text = value.message?.trim() || (hint ?? '');
  if (!text) return undefined;
  text = sanitizeCliStderr(text).trim();
  if (redactText) text = redactText(text);
  else if (redactRecord) {
    const redacted = redactRecord({ message: text }) as { message?: unknown } | undefined;
    if (typeof redacted?.message === 'string') text = redacted.message;
  }
  const normalized = text.replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!normalized) return undefined;
  const code = isCliError(value) ? (value.reasonCode ?? diag?.reasonCode) : diag?.reasonCode;
  return { ...(code ? { code } : {}), message: normalized };
}

/** The Worker can fill unused variables in an admitted native launch. */
export function mergeNativeLaunchEnv<Value extends string | null | undefined>(
  host: Record<string, Value>,
  native?: Readonly<Record<string, string>>,
): Record<string, Value | string> {
  if (!native) return host;
  const boundKeys = new Set(
    Object.entries(host)
      .filter(([, value]) => value)
      .map(([key]) => key.toUpperCase()),
  );
  return {
    ...host,
    ...Object.fromEntries(Object.entries(native).filter(([key]) => !boundKeys.has(key.toUpperCase()))),
  };
}

/** The caller derives executable, cwd, argv and the account environment from a Host-approved grant. */
export function createAgentAdapterNativeProcess(
  approveLaunch: (input: Parameters<NativeRun>[0]) => ApprovedLaunch | Promise<ApprovedLaunch>,
): NativeRun {
  return async (input, signal) => {
    signal.throwIfAborted();
    const { redactRecord, redactText, onFailure, ...launch } = await approveLaunch(input);
    signal.throwIfAborted();
    return (async function* () {
      signal.throwIfAborted();
      for await (const value of spawnCli({ ...launch, signal, inheritParentEnv: false, outputMode: 'ndjson' })) {
        const exitCode = isCliError(value) ? value.exitCode || null : isCliTimeout(value) ? null : undefined;
        if (exitCode !== undefined) {
          const detail = formatCliFailureDetail(value, redactRecord, redactText);
          if (detail) onFailure?.(detail);
          yield { kind: 'exit' as const, code: exitCode };
          return;
        }
        if (!isLivenessWarning(value))
          yield { kind: 'record' as const, value: redactRecord ? redactRecord(value) : value };
      }
      yield { kind: 'exit' as const, code: signal.aborted ? null : 0 };
    })();
  };
}
