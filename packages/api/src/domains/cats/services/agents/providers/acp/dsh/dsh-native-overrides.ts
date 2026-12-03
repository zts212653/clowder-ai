import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { writeFileAtomic } from '../../../../../../../config/write-file-atomic.js';
import { resolveCatCafeDataRoot } from '../../../../../../../utils/cli-process-ownership.js';
import { AcpSessionBindingError } from '../active-session-cache.js';

const observedDefaults = z
  .object({
    base: z.object({ model: z.string().optional(), effort: z.string().optional() }).strict(),
    modelEfforts: z.array(z.tuple([z.string(), z.string()])),
  })
  .strict();
const overrideState = z
  .object({ model: z.boolean(), effort: z.boolean(), defaults: observedDefaults.optional() })
  .strict();
type OverrideState = z.infer<typeof overrideState>;
type OverrideKind = 'model' | 'thought_level';

/** Persist Host intent and values observed before an override, scoped to the original binding. */
function openDshNativeOverrides(scope: string) {
  const directory = join(resolveCatCafeDataRoot(), 'dsh-native-overrides');
  const path = join(directory, `${createHash('sha256').update(scope).digest('hex')}.json`);
  // A missing record means this Host never tracked the binding (an upgrade), not "no override".
  let current: OverrideState | undefined;
  try {
    current = overrideState.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AcpSessionBindingError('dsh_native_override_state_unavailable: 无法读取 DSH 覆盖记录，原会话已保留。');
    }
  }
  return {
    previous: current,
    known: current !== undefined,
    record(next: OverrideState) {
      if (isDeepStrictEqual(current, next)) return;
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

export function beginDshNativeOverrides(scope: string, requested: Pick<OverrideState, 'model' | 'effort'>) {
  const journal = openDshNativeOverrides(scope);
  const previous = journal.previous ?? { model: false, effort: false };
  const clearModel = previous.model && !requested.model;
  const clearEffort = previous.effort && !requested.effort;
  // Provider writes are validated locally before this hook runs; persisting intent only then
  // keeps a locally rejected option from becoming a recorded override while still covering a
  // Host exit after the carrier has applied an option whose RPC was already sent.
  let pending = previous;
  const mark = (kind: OverrideKind, defaults?: OverrideState['defaults']) => {
    const field = kind === 'model' ? 'model' : 'effort';
    if (!requested[field] || pending[field]) return;
    pending = { ...pending, [field]: true, ...(defaults ? { defaults } : {}) };
    journal.record(pending);
  };
  return {
    known: journal.known,
    wasOverridden: previous.model || previous.effort,
    defaults: previous.defaults,
    clearModel,
    clearEffort,
    mark,
    finish: (defaults?: OverrideState['defaults']) =>
      journal.record({ ...requested, ...(defaults && (requested.model || requested.effort) ? { defaults } : {}) }),
  };
}
