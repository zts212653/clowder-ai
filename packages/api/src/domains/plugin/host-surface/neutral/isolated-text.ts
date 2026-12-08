import { z } from 'zod';
import type { IsolatedTextTurn } from '../../../cats/services/types.js';

const requestSchema = z.strictObject({
  catId: z.string().trim().min(1).max(120),
  text: z
    .string()
    .trim()
    .min(1)
    .refine((text) => Buffer.byteLength(text, 'utf8') <= 32_768),
});
const unavailable = { status: 'unavailable' } as const;

export interface PluginIsolatedTextServices {
  listMemberIds(): readonly string[];
  prepare(catId: string): IsolatedTextTurn | undefined;
}

export interface PluginIsolatedTextHost {
  listEligibleMemberIds(): Promise<readonly string[]>;
  run(
    input: z.input<typeof requestSchema>,
    signal?: AbortSignal,
  ): Promise<{ readonly status: 'completed'; readonly text: string } | typeof unavailable>;
}

export function createPluginIsolatedTextHost(deps: {
  readonly services: PluginIsolatedTextServices;
  readonly assertCurrent: () => Promise<void>;
  readonly activationSignal?: AbortSignal;
}): PluginIsolatedTextHost {
  return Object.freeze<PluginIsolatedTextHost>({
    async listEligibleMemberIds() {
      await deps.assertCurrent();
      return deps.services.listMemberIds().filter((catId) => deps.services.prepare(catId) !== undefined);
    },
    async run(unsafe, callerSignal) {
      const parsed = requestSchema.safeParse(unsafe);
      if (!parsed.success) return unavailable;
      const signal = AbortSignal.any([
        AbortSignal.timeout(60_000),
        ...(deps.activationSignal ? [deps.activationSignal] : []),
        ...(callerSignal ? [callerSignal] : []),
      ]);
      const assertCurrent = async () => {
        signal.throwIfAborted();
        await deps.assertCurrent();
        signal.throwIfAborted();
      };
      try {
        await assertCurrent();
        const prepared = deps.services.prepare(parsed.data.catId);
        if (!prepared) return unavailable;
        const text = (await prepared(parsed.data.text, { signal, assertCurrent }))?.trim();
        await assertCurrent();
        return text && Buffer.byteLength(text, 'utf8') <= 16_384 ? { status: 'completed' as const, text } : unavailable;
      } catch {
        return unavailable;
      }
    },
  });
}
