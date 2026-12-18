import {
  type CliSpawnerDeps,
  isCliError,
  isCliPlainTextResult,
  isCliTimeout,
  spawnCli,
} from '../../../../../utils/cli-spawn.js';

export interface QoderCustomModelIdentity {
  readonly requestedModel: string;
  readonly displayName: string;
}

export interface QoderModelListInput {
  readonly binary: string;
  readonly profileDir: string;
  readonly workingDirectory: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

/** Native 1.1.51 lists custom entries as `Display name (provider/model-id)`. */
export function resolveQoderCustomModelIdentity(output: string, requestedModel: string): QoderCustomModelIdentity {
  const rows = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const custom = rows.flatMap((line) => {
    const match = /^(.+) \(([^()\s]+\/[^()\s]+)\)$/.exec(line);
    return match?.[1] && match[2] ? [{ requestedModel: match[2], displayName: match[1] }] : [];
  });
  const matches = custom.filter((entry) => entry.requestedModel === requestedModel);
  const entry = matches[0];
  // The native list truncates keys longer than 40 characters. It cannot prove
  // which full key owns that row; never tell the user to reinstall an existing model.
  if (!entry && requestedModel.length > 40) throw new Error('qoder_custom_model_identity_unverifiable');
  if (!entry || matches.length !== 1) throw new Error('qoder_custom_model_unavailable');
  if (
    /^(?:auto|default)$/i.test(entry.displayName) ||
    rows.includes(entry.displayName) ||
    custom.filter((candidate) => candidate.displayName === entry.displayName).length !== 1
  ) {
    throw new Error('qoder_custom_model_identity_ambiguous');
  }
  return entry;
}

/** Read the exact member's catalog without starting an inference or opening a session. */
export async function listQoderModels(
  input: QoderModelListInput,
  deps: Pick<CliSpawnerDeps, 'spawnFn' | 'terminationGraces'> & { timeoutMs?: number } = {},
): Promise<string> {
  if (input.signal?.aborted) throw new Error('qoder_custom_model_catalog_cancelled');
  const { timeoutMs = 20_000, ...spawnDeps } = deps;
  const deadline = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
  let output: string | undefined;
  let failed = false;
  try {
    for await (const event of spawnCli(
      {
        command: input.binary,
        args: ['--config-dir', input.profileDir, '--setting-sources', 'user', '--list-models'],
        cwd: input.workingDirectory,
        env: Object.fromEntries(
          Object.entries(input.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        inheritParentEnv: false,
        bindExecutionOwner: false,
        signal,
        outputMode: 'plainText',
        maxStdoutBytes: 1024 * 1024,
      },
      spawnDeps,
    )) {
      if (isCliPlainTextResult(event) && event.exitCode === 0 && event.signal === null) output = event.stdout;
      if (isCliError(event) || isCliTimeout(event)) failed = true;
    }
  } catch {
    failed = true;
  } finally {
    clearTimeout(timer);
  }
  if (input.signal?.aborted) throw new Error('qoder_custom_model_catalog_cancelled');
  if (timedOut) throw new Error('qoder_custom_model_catalog_timeout');
  if (failed || output === undefined) throw new Error('qoder_custom_model_catalog_unavailable');
  return output;
}
