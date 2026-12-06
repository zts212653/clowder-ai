import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type AgyKeychainIdentityInspector, resolveAgyQuotaExecutionOwner } from '../config/agy-quota-identity.js';
import { readAgyQuota, recordAgyQuota } from '../config/agy-quota-store.js';
import { createAgyQuotaTerminal } from '../config/agy-quota-terminal.js';
import type { createAgentAdapterV2Access } from '../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { agyAdapter } from '../domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveUserId } from '../utils/request-identity.js';
import { resolveAccountProjectRoot } from './accounts-project-root.js';

const querySchema = z.object({ projectPath: z.string().optional() }).strict();

export type AgentQuotaAccess = Pick<ReturnType<typeof createAgentAdapterV2Access>, 'quotaAdapter' | 'quota'>;

async function queryAgyAccountQuota(
  root: string,
  ref: string,
  signal: AbortSignal,
  options: {
    quotaAccess?: AgentQuotaAccess;
    keychainIdentityInspector?: AgyKeychainIdentityInspector;
  },
) {
  const { quotaAccess, keychainIdentityInspector } = options;
  const owner = await resolveAgyQuotaExecutionOwner(root, ref, { keychainIdentityInspector });
  if (!owner) throw new Error('agy_quota_account_required');
  const { accountRevision, credentialVersion } = owner.snapshot;
  if (!credentialVersion) throw new Error('agy_quota_owner_unknown');
  signal.throwIfAborted();
  const adapter = await quotaAccess?.quotaAdapter(agyAdapter);
  if (!quotaAccess || !adapter) throw new Error('agy_quota_adapter_unavailable');
  const account = { projectRoot: root, accountRef: ref, accountRevision, credentialVersion };
  const { observation } = await quotaAccess.quota(adapter.ref, {
    account: { ...account, quotaTerminal: createAgyQuotaTerminal(account, keychainIdentityInspector) },
    catalog: adapter.catalog,
    signal,
  });
  signal.throwIfAborted();
  const { observedAt, windows } = observation;
  const items = windows.map((window) => ({
    label: window.label,
    poolId: window.id,
    percentKind: 'remaining',
    usedPercent: Math.round((1 - window.used) * 10_000) / 100,
    ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
  }));
  const outcome = await recordAgyQuota({ root, account: owner.snapshot, items, observedAt, keychainIdentityInspector });
  if (outcome === 'credential_changed') {
    throw new Error('agy_quota_credential_changed');
  }
  if (outcome === 'invalid') {
    throw new Error('agy_quota_reading_unavailable');
  }
  const agyQuota = readAgyQuota(root, ref, credentialVersion);
  if (!agyQuota) throw new Error('agy_quota_reading_unavailable');
  return { accountRef: ref, agyQuota };
}

function mapAgyQuotaRouteError(error: unknown): { status: 409 | 503; code: string } {
  const raw = error instanceof Error ? error.message : '';
  const status = raw === 'agy_quota_credential_changed' ? 409 : 503;
  const code = raw.startsWith('agy_quota_') ? raw : 'agy_quota_reading_unavailable';
  return { status, code };
}

export function registerAgyQuotaRoutes(
  app: FastifyInstance,
  keychainIdentityInspector?: AgyKeychainIdentityInspector,
  quotaAccess?: AgentQuotaAccess,
): void {
  app.post('/api/accounts/:profileId/agy/quota', async (request, reply) => {
    if (!resolveUserId(request)) return reply.code(401).send({ error: 'Identity required' });
    const parsed = querySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid query' });
    const root = await resolveAccountProjectRoot(parsed.data.projectPath);
    if (!root) return reply.code(400).send({ error: 'Invalid project path' });
    const { profileId } = request.params as { profileId: string };
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    reply.raw.once('close', abort);
    if (request.raw.aborted || reply.raw.destroyed) abort();
    try {
      return await queryAgyAccountQuota(root, profileId, controller.signal, {
        quotaAccess,
        keychainIdentityInspector,
      });
    } catch (error) {
      const mapped = mapAgyQuotaRouteError(error);
      return reply.code(mapped.status).send({ error: mapped.code });
    } finally {
      request.raw.off('aborted', abort);
      reply.raw.off('close', abort);
    }
  });
}
