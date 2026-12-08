import { isDeepStrictEqual } from 'node:util';
import type { AccountQuotaObservation } from '@cat-cafe/shared';
import type { createAgentAdapterV2Access } from '../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import type { AgentAdapterAccountScope } from '../domains/plugin/declared/agent-adapter-access.js';
import { codexAdapter } from '../domains/plugin/declared/agent-adapter-official-clients.js';
import { officialQuotaFailure } from './accounts-quota-feedback.js';

export type CodexQuotaAccess = Pick<ReturnType<typeof createAgentAdapterV2Access>, 'quotaAdapter' | 'quota'>;

const allowedHeaders = [
  'x-codex-primary-used-percent',
  'x-codex-secondary-used-percent',
  'x-codex-primary-reset-at',
  'x-codex-secondary-reset-at',
  'x-codex-credits-balance',
];

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

async function projectQuotaResponse(response: Response, secrets: readonly string[]) {
  const reader = response.body?.getReader();
  if (!reader) return { usage: {}, headers: {} };
  const bytes = 1024 * 1024;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > bytes) throw new Error('codex_quota_response_too_large');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const raw = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const limit = object(raw.rate_limit);
  const rate_limit = Object.fromEntries(
    ['primary_window', 'secondary_window', 'spark_primary', 'spark_secondary', 'code_review'].map((name) => {
      const value = object(limit[name]);
      const { used_percent, limit_window_seconds, reset_at, label } = value;
      return [
        name,
        {
          ...(typeof used_percent === 'number' ? { used_percent } : {}),
          ...(typeof limit_window_seconds === 'number' ? { limit_window_seconds } : {}),
          ...(typeof reset_at === 'number' || (typeof reset_at === 'string' && Number.isFinite(Date.parse(reset_at)))
            ? { reset_at }
            : {}),
          ...(typeof label === 'string' &&
          label.length <= 200 &&
          !secrets.some((secret) => label.includes(secret)) &&
          !/Bearer\s|eyJ[\w-]+\.[\w-]+\./i.test(label)
            ? { label }
            : {}),
        },
      ];
    }),
  );
  const usage = {
    rate_limit,
    ...(typeof raw.credits_balance === 'number' ? { credits_balance: raw.credits_balance } : {}),
  };
  const headers = Object.fromEntries(
    allowedHeaders.flatMap((header) => {
      const value = response.headers.get(header)?.trim();
      return value && /^[+-]?\d{1,16}(?:\.\d{1,16})?$/.test(value) ? [[header, value]] : [];
    }),
  );
  return { usage, headers };
}

/** One fixed quota request, bound to the currently admitted account and Worker. */
export async function readCodexQuotaViaAdapter({
  access,
  account,
  read,
  assertCurrent,
  onFailure,
  secrets,
}: {
  access: CodexQuotaAccess;
  account: Omit<AgentAdapterAccountScope, 'quotaRequest' | 'quotaTerminal'>;
  read: (signal: AbortSignal) => Promise<Response>;
  assertCurrent: () => void;
  onFailure?: (failure: NonNullable<AccountQuotaObservation['failure']>) => void;
  secrets: string[];
}) {
  const adapter = await access.quotaAdapter(codexAdapter);
  if (!adapter) throw new Error('codex_quota_adapter_unavailable');
  let dispatched = false;
  let observedAt: number | undefined;
  const { observation } = await access.quota(adapter.ref, {
    catalog: adapter.catalog,
    account: {
      ...account,
      async quotaRequest(input, signal) {
        signal.throwIfAborted();
        if (dispatched || input.requestId !== 'quota' || !isDeepStrictEqual(input.body, {}))
          throw new Error('codex_quota_request_not_allowed');
        assertCurrent();
        dispatched = true;
        const response = await read(signal);
        const payload = response.ok ? await projectQuotaResponse(response, secrets) : undefined;
        if (!response.ok) {
          if (onFailure) onFailure(await officialQuotaFailure(response, secrets));
          else await response.body?.cancel();
        }
        signal.throwIfAborted();
        assertCurrent();
        if (payload) observedAt = Date.now();
        return {
          status: response.status,
          statusText: '',
          ...(payload ? { payload: { ...payload, observedAt } } : {}),
        };
      },
    },
  });
  assertCurrent();
  if (
    observedAt === undefined ||
    observation.observedAt !== observedAt ||
    observation.source !== 'provider-response' ||
    !('windows' in observation)
  )
    throw new Error('codex_quota_reading_unavailable');

  return {
    observedAt: observation.observedAt,
    items: observation.windows.map((window) => {
      const remaining = window.id === 'codex-overflow';
      const percent = (remaining ? 1 - window.used : window.used) * 100;
      return {
        poolId: window.id,
        label: window.label,
        usedPercent: Number(percent.toFixed(10)),
        percentKind: remaining ? ('remaining' as const) : ('used' as const),
        ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      };
    }),
  };
}
