import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AgentAdapterNativeRuntime,
  AgentAdapterOperation,
  AgentAdapterOriginalPreferences,
} from '@clowder-ai/agent-contract';
import { z } from 'zod';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import type { AgentAdapterSessionScope } from '../agent-adapter-session-provider.js';
import { readAgentResourceFile } from './agent-file-resources.js';

const preferences = z.string().max(2048);
const legacyRecord = z.strictObject({
  model: z.boolean(),
  effort: z.boolean(),
  defaults: z
    .strictObject({
      base: z.strictObject({ model: preferences.optional(), effort: preferences.optional() }),
      modelEfforts: z.array(z.tuple([preferences, preferences])).max(128),
    })
    .optional(),
});

/** Read only the old preference sidecar selected by the Host's exact admitted binding. */
export async function readAgentOriginalPreferences(
  directory: string,
  scope: readonly [
    roleId: string,
    profileId: string,
    workspace: string,
    userId: string,
    accountRef: string | undefined,
    nativeId: string,
  ],
  signal: AbortSignal,
): Promise<AgentAdapterOriginalPreferences | undefined> {
  signal.throwIfAborted();
  const file = `${createHash('sha256').update(JSON.stringify(scope)).digest('hex')}.json`;
  const record = await readAgentResourceFile(directory, file, signal, async (handle, size) => {
    if (size > 64 * 1024 || (await handle.stat()).nlink !== 1) return null;
    const payload = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(payload);
    if (bytesRead !== size) return null;
    try {
      const result = legacyRecord.safeParse(JSON.parse(payload.toString('utf8', 0, bytesRead)));
      return result.success ? result.data : null;
    } catch {
      return null;
    }
  });
  if (record === undefined) return;
  if (record === null) return { provenance: 'unverified' };
  const base = record.defaults?.base;
  return {
    provenance: 'legacy_record',
    modelOverridden: record.model,
    effortOverridden: record.effort,
    ...(base?.model &&
      record.defaults && {
        baseline: { model: base.model, effort: base.effort, modelEfforts: record.defaults.modelEfforts },
      }),
  };
}

/** Extend an already admitted ACP session without passing a filename or accepting a coordinate from the Worker. */
export function projectOriginalPreferences(
  ports: AgentAdapterNativeRuntime | undefined,
  directory: string,
  roleId: string,
  action: AgentAdapterOperation,
  scope: AgentAdapterSessionScope,
  lifetime: AbortSignal,
): AgentAdapterNativeRuntime | undefined {
  const nativeId =
    action === 'openSession' ? scope.resumeNativeSessionId : action === 'startTurn' ? scope.nativeSessionId : undefined;
  const userId = scope.hostOptions?.auditContext?.userId;
  if (!ports || !nativeId || !userId) return ports;
  const { acp, prepare } = ports;
  const readConfiguration = acp?.readConfiguration;
  const accountRef = scope.hostOptions?.executionAccount?.accountRef;
  const read = async (requested: AbortSignal) => {
    const signal = AbortSignal.any([lifetime, requested]);
    signal.throwIfAborted();
    const cwd = await realpath(scope.cwd);
    return readAgentOriginalPreferences(
      join(resolveCatCafeDataRoot(), directory),
      [roleId, roleId, cwd, userId, accountRef, nativeId],
      signal,
    );
  };
  return {
    ...ports,
    ...(prepare && {
      async prepare(input, signal) {
        if (input.hostSessionId !== scope.sessionId || input.resumeNativeSessionId !== nativeId)
          throw new Error('Original ACP configuration is outside its admitted session');
        const prepared = await prepare.call(ports, input, signal);
        return { ...prepared, originalPreferences: prepared.originalPreferences ?? (await read(signal)) };
      },
    }),
    ...(acp &&
      readConfiguration && {
        acp: {
          ...acp,
          async readConfiguration(hostSessionId, signal) {
            if (hostSessionId !== scope.sessionId)
              throw new Error('Original ACP configuration is outside its admitted session');
            const configuration = await readConfiguration.call(acp, hostSessionId, signal);
            if (configuration.nativeSessionId !== nativeId)
              throw new Error('Original ACP configuration is outside its admitted session');
            return { ...configuration, originalPreferences: configuration.originalPreferences ?? (await read(signal)) };
          },
        },
      }),
  };
}
