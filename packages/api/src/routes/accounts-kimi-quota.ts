import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveKimiQuotaExecutionOwner } from '../config/kimi-quota-identity.js';
import { readKimiQuota, recordKimiQuota } from '../config/kimi-quota-store.js';
import {
  acquireKimiOAuthRefreshLease,
  isKimiManagedOAuthDirectory,
  kimiManagedOAuthHome,
} from '../config/native-accounts/kimi-managed-oauth.js';
import type { createAgentAdapterV2Access } from '../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { captureTerminalInteraction } from '../domains/terminal/capture-terminal-interaction.js';
import { resolveCliCommand } from '../utils/cli-resolve.js';
import { resolveUserId } from '../utils/request-identity.js';
import { sanitizeCliStderr } from '../utils/sanitize-cli-stderr.js';
import { resolveAccountProjectRoot } from './accounts-project-root.js';
import { type CodexUsageItem, probeKimiQuotaViaCli } from './quota.js';

const querySchema = z.object({ projectPath: z.string().optional() }).strict();

export type KimiAccountQuotaSampler = (
  launchEnv: Readonly<Record<string, string>>,
) => Promise<{ observedAt: number; items: CodexUsageItem[] }>;

type AdapterAccess = ReturnType<typeof createAgentAdapterV2Access>;
type AccountAdapterQuota = AdapterAccess['quota'];
type SelectedAdapter = Awaited<ReturnType<AdapterAccess['quotaAdapter']>>;
export interface KimiAccountQuotaDispatch {
  resolve(): Promise<SelectedAdapter | undefined>;
  quota: AccountAdapterQuota;
}

const defaultKimiAccountQuotaSampler: KimiAccountQuotaSampler = async (launchEnv) => {
  let observedAt = Date.now();
  const items = await probeKimiQuotaViaCli(launchEnv as NodeJS.ProcessEnv, {
    isolatedEnv: true,
    onObservedAt: (sampledAtMs) => {
      observedAt = sampledAtMs;
    },
  });
  return { observedAt, items };
};

export async function queryKimiAccountQuota(
  root: string,
  ref: string,
  sample: KimiAccountQuotaSampler = defaultKimiAccountQuotaSampler,
  adapter?: SelectedAdapter & { quota: AccountAdapterQuota },
) {
  const owner = resolveKimiQuotaExecutionOwner(root, ref);
  if (!owner) throw new Error('kimi_quota_account_required');
  const { credentialVersion, accountRevision } = owner.snapshot;
  if (!credentialVersion) throw new Error('kimi_quota_owner_unknown');
  const managed = isKimiManagedOAuthDirectory(owner.shareDir);
  if (managed && owner.shareDir !== kimiManagedOAuthHome(root, ref))
    throw new Error('kimi_managed_oauth_home_required');
  const release = managed
    ? await acquireKimiOAuthRefreshLease(owner.shareDir, new AbortController().signal)
    : undefined;
  const readCurrent = () => {
    const current = resolveKimiQuotaExecutionOwner(root, ref);
    if (
      current?.snapshot.accountRevision !== accountRevision ||
      current.snapshot.credentialVersion !== credentialVersion
    )
      throw new Error('kimi_quota_credential_changed');
    return current.launchEnv;
  };
  try {
    const result = adapter
      ? await adapter.quota(adapter.ref, {
          account: {
            projectRoot: root,
            accountRef: ref,
            accountRevision,
            credentialVersion,
            quotaTerminal: {
              async capture({ submit }, signal) {
                if (submit !== '/usage') throw new Error('Terminal input is not authorized');
                signal.throwIfAborted();
                const env = readCurrent();
                const command = resolveCliCommand('kimi');
                if (!command) throw new Error('kimi_quota_reading_unavailable');
                const result = await captureTerminalInteraction({
                  command,
                  args: [],
                  cwd: root,
                  env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...env },
                  submit,
                  startAfterMs: 4500,
                  settleAfterMs: 2500,
                  signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
                });
                readCurrent();
                return { ...result, output: sanitizeCliStderr(result.output) };
              },
            },
          },
          catalog: adapter.catalog,
        })
      : undefined;
    const observation = result?.observation;
    if (observation && !('windows' in observation)) throw new Error('kimi_quota_reading_unavailable');
    const { observedAt, items } = observation
      ? {
          observedAt: observation.observedAt,
          items: observation.windows.map((window) => ({
            label: window.label,
            poolId: window.id,
            percentKind: 'used' as const,
            usedPercent: window.used * 100,
            ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
          })),
        }
      : await sample(owner.launchEnv);
    if (!items.length) throw new Error('kimi_quota_reading_unavailable');
    if (!recordKimiQuota({ root, account: owner.snapshot, items, observedAt })) {
      throw new Error('kimi_quota_credential_changed');
    }
    const kimiQuota = readKimiQuota(root, ref, credentialVersion);
    return {
      accountRef: ref,
      ...(kimiQuota ? { kimiQuota } : {}),
      ...(result ? { adapterOrigin: { ...result.binding, cutoverState: 'active' as const } } : {}),
    };
  } finally {
    await release?.();
  }
}

export function registerKimiQuotaRoutes(
  app: FastifyInstance,
  sample: KimiAccountQuotaSampler = defaultKimiAccountQuotaSampler,
  dispatch?: KimiAccountQuotaDispatch,
): void {
  const pending = new Map<string, ReturnType<typeof queryKimiAccountQuota>>();
  app.post('/api/accounts/:profileId/kimi/quota', async (request, reply) => {
    if (!resolveUserId(request)) return reply.code(401).send({ error: 'Identity required' });
    const parsed = querySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid query' });
    const root = await resolveAccountProjectRoot(parsed.data.projectPath);
    if (!root) return reply.code(400).send({ error: 'Invalid project path' });
    const { profileId } = request.params as { profileId: string };
    try {
      const selected = await dispatch?.resolve();
      const key = JSON.stringify([root, profileId, selected]);
      let query = pending.get(key);
      if (!query) {
        query = queryKimiAccountQuota(
          root,
          profileId,
          sample,
          dispatch && selected ? { ...selected, quota: dispatch.quota } : undefined,
        );
        pending.set(key, query);
      }
      try {
        return await query;
      } finally {
        if (pending.get(key) === query) pending.delete(key);
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      return reply.code(code === 'kimi_quota_credential_changed' ? 409 : 503).send({
        error:
          code.startsWith('kimi_quota_') ||
          code.startsWith('kimi_managed_oauth_') ||
          code === 'agent_adapter_cutover_unavailable'
            ? code
            : 'kimi_quota_reading_unavailable',
      });
    }
  });
}
