import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../../../../../../../config/write-file-atomic.js';
import { resolveCatCafeDataRoot } from '../../../../../../../utils/cli-process-ownership.js';
import { AcpSessionBindingError } from '../active-session-cache.js';

const overrideState = z.object({ model: z.boolean(), effort: z.boolean() }).strict();
type OverrideState = z.infer<typeof overrideState>;

/** Persist only Host intent, scoped to the original binding. Session values are never defaults. */
function openDshNativeOverrides(scope: string) {
  const directory = join(resolveCatCafeDataRoot(), 'dsh-native-overrides');
  const path = join(directory, createHash('sha256').update(scope).digest('hex') + '.json');
  let current: OverrideState;
  try {
    current = overrideState.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AcpSessionBindingError('dsh_native_override_state_unavailable: 无法读取 DSH 覆盖记录，原会话已保留。');
    }
    current = { model: false, effort: false };
  }
  return {
    previous: current,
    record(next: OverrideState) {
      if (next.model === current.model && next.effort === current.effort) return;
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileAtomic(path, JSON.stringify(next), { mode: 0o600 });
        current = next;
      } catch {
        throw new AcpSessionBindingError(
          'dsh_native_override_state_unavailable: 无法保存 DSH 覆盖记录，原会话已保留。',
        );
      }
    },
  };
}

export function dshDefaultsUnavailable() {
  return new AcpSessionBindingError(
    'dsh_native_defaults_unavailable: 无法确认 DSH 会话的原生默认模型或强度，原会话已保留。',
  );
}

export function beginDshNativeOverrides(scope: string, requested: OverrideState, defaultsKnown: boolean) {
  const journal = openDshNativeOverrides(scope);
  const clearModel = journal.previous.model && !requested.model;
  const clearEffort = journal.previous.effort && !requested.effort;
  if (!defaultsKnown && (clearModel || clearEffort)) throw dshDefaultsUnavailable();
  // Record intent before the RPC, so an override can survive a Host exit after the carrier applies it.
  journal.record({
    model: journal.previous.model || requested.model,
    effort: journal.previous.effort || requested.effort,
  });
  return { clearModel, clearEffort, finish: () => journal.record(requested) };
}
