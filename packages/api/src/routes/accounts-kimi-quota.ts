import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  acquireKimiOAuthRefreshLease,
  isKimiManagedOAuthDirectory,
  kimiManagedOAuthHome,
} from '../config/kimi-managed-oauth.js';
import { resolveKimiQuotaExecutionOwner } from '../config/kimi-quota-identity.js';
import { readKimiQuota, recordKimiQuota } from '../config/kimi-quota-store.js';
import { readActiveAgentAdapter } from '../domains/plugin/declared/agent-adapter/agent-adapter-cutover.js';
import type { createKimiAdapterQuotaReader } from '../domains/plugin/declared/agent-adapter-kimi-quota.js';
import { resolveUserId } from '../utils/request-identity.js';
import { resolveAccountProjectRoot } from './accounts-project-root.js';
import { type CodexUsageItem, probeKimiQuotaViaCli } from './quota.js';

const querySchema = z.object({ projectPath: z.string().optional() }).strict();

export type KimiAccountQuotaSampler = (
  launchEnv: Readonly<Record<string, string>>,
) => Promise<{ observedAt: number; items: CodexUsageItem[] }>;

type AccountAdapterQuota = ReturnType<typeof createKimiAdapterQuotaReader>;
type SelectedAdapter = NonNullable<Awaited<ReturnType<typeof readActiveAgentAdapter>>>;
export interface KimiAccountQuotaDispatch {
  resolve(): Promise<SelectedAdapter | undefined>;
  quota: AccountAdapterQuota;
}

export function createAccountAdapterQuotaDispatch(
  dataDir: string,
  client: string,
  quota: AccountAdapterQuota,
): KimiAccountQuotaDispatch {
  return { resolve: () => readActiveAgentAdapter(dataDir, client), quota };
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
  try {
    const result = adapter
      ? await adapter.quota(adapter.ref, {
          account: { projectRoot: root, accountRef: ref, accountRevision, credentialVersion },
          catalog: adapter.catalog,
        })
      : undefined;
    const { observedAt, items } = result
      ? {
          observedAt: result.observation.observedAt,
          items: result.observation.windows.map((window) => ({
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
