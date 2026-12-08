import { createHash } from 'node:crypto';
import type { AgentAdapterOriginalPreferences } from '@clowder-ai/agent-contract';
import { z } from 'zod';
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
