import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getRegisteredAcpConfig } from '../config/cat-config-loader.js';
import { getResolvedCats } from '../config/resolved-cats.js';
import { AuditEventTypes, getEventAuditLog } from '../domains/cats/services/orchestration/EventAuditLog.js';
import { dshDesktopAdapterRef, type OfficialDshAdapter } from '../domains/plugin/declared/official-dsh-adapter.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { resolveDshDesktopHome } from '../utils/dsh-desktop-launch.js';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';
import { requirePrivilegedRouteOwner } from '../utils/privileged-route-guard.js';
import { type DshDesktopSource, prepareDshDesktopSetup, readDshDesktopSetup } from './dsh-desktop-setup.js';
import { type DshSetupLaunch, resolveDshSetupLaunch } from './dsh-setup-launch.js';
import { type PreparedDshSetup, prepareDshSetup, readDshSetup, testDshSetup } from './dsh-setup-service.js';
import { discoverNativeRuntimes } from './native-runtimes.js';
import { requestLifetime } from './plugin/plugin-webhook-forwarding-routes.js';

const selection = z
  .object({
    runtimeId: z.string().min(1).max(160),
    sourceProfile: z
      .string()
      .regex(/^[\w-]+$/)
      .max(80)
      .optional(),
  })
  .strict();
const prepare = selection
  .extend({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    provider: z.string().min(1).max(256),
    model: z.string().min(1).max(512),
    memberId: z.string().min(1).max(160).optional(),
  })
  .strict();
const preferences = z.object({
  model: z.string().min(1).max(512).optional(),
  effort: z.string().min(1).max(160).optional(),
});
const test = preferences.extend({ id: z.string().uuid() }).strict();
async function desktopSourceFor(id: string): Promise<DshDesktopSource> {
  const cwd = resolveActiveProjectRoot();
  const runtime = (await discoverNativeRuntimes(cwd)).runtimes.find((item) => item.id === id);
  if (!runtime?.installed || !('dshDesktop' in runtime) || !runtime.dshDesktop || !runtime.command)
    throw Error('dsh_setup_custom_startup');
  return { command: runtime.command, cwd, ...(await resolveDshDesktopHome(runtime.command)) };
}

async function launchFor(id: string) {
  const root = resolveActiveProjectRoot();
  const runtime = (await discoverNativeRuntimes(root)).runtimes.find((item) => item.id === id);
  if (!runtime?.installed || !('acp' in runtime) || !runtime.acp || runtime.acp.transport === 'httpstream')
    throw Error('dsh_setup_custom_startup');
  return resolveDshSetupLaunch(runtime.acp.command, runtime.acp.startupArgs, root);
}

const inspect = selection.extend({
  savedModel: z.union([z.string().max(512), z.tuple([z.string().max(256), z.string().max(512)])]).optional(),
});

interface DshSetupRouteOptions {
  adapter?: () => OfficialDshAdapter;
  readDesktop?: typeof readDshDesktopSetup;
  prepareDesktop?: typeof prepareDshDesktopSetup;
  resolveLaunch?: (id: string) => DshSetupLaunch | Promise<DshSetupLaunch>;
  resolveDesktopLaunch?: (id: string) => DshDesktopSource | Promise<DshDesktopSource>;
  audit?: (target: string, owner: string) => Promise<unknown>;
}
export function registerDshSetupRoutes(app: FastifyInstance, options: DshSetupRouteOptions = {}) {
  const resolveLaunch = options.resolveLaunch ?? launchFor;
  const readDesktop = options.readDesktop ?? readDshDesktopSetup;
  const prepareDesktop = options.prepareDesktop ?? prepareDshDesktopSetup;
  async function resolveDesktop(runtimeId: string, signal: AbortSignal) {
    if (!runtimeId.startsWith('plugin:'))
      return { source: await (options.resolveDesktopLaunch ?? desktopSourceFor)(runtimeId) };
    if (runtimeId !== dshDesktopAdapterRef) throw Error('dsh_setup_custom_startup');
    const adapter = await options.adapter?.().observe(signal);
    if (!adapter?.candidate) throw Error('dsh_setup_custom_startup');
    const command = adapter.candidate.command;
    const source = options.resolveDesktopLaunch
      ? await options.resolveDesktopLaunch(runtimeId)
      : { command, cwd: resolveActiveProjectRoot(), ...(await resolveDshDesktopHome(command)) };
    if (source.command !== command || !(await adapter.isCurrent())) throw Error('dsh_setup_changed');
    return { source, adapter };
  }
  const audit =
    options.audit ??
    ((target: string, owner: string) =>
      getEventAuditLog().append({
        type: AuditEventTypes.CONFIG_UPDATED,
        data: { target, operator: owner },
      }));
  const receipts = new Map<
    string,
    { owner: string; at: number; value: PreparedDshSetup; adapterCurrent?: () => Promise<boolean> }
  >();
  let busy = false;
  function route<T>(
    action: string,
    schema: z.ZodType<T>,
    handler: (data: T, owner: string, signal: AbortSignal) => Promise<unknown>,
  ) {
    app.post(`/api/cats/dsh-setup/${action}`, async (request, reply) => {
      if (!isDirectLoopbackRequest(request)) return reply.code(403).send({ error: 'dsh_setup_local_only' });
      const owner = requirePrivilegedRouteOwner(request, reply, { surface: 'DSH setup' });
      if (!owner.ok) return owner.response;
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'dsh_setup_invalid_request' });
      if (busy) return reply.code(409).send({ error: 'dsh_setup_busy' });
      busy = true;
      const lifetime = requestLifetime(request, reply);
      try {
        for (const [id, receipt] of receipts) if (Date.now() - receipt.at > 10 * 60_000) receipts.delete(id);
        return await handler(parsed.data, owner.userId, lifetime.signal);
      } catch (error) {
        const code =
          error instanceof Error && /^dsh_[a-z_]+$/.test(error.message) ? error.message : 'dsh_setup_unavailable';
        // Raw DSH errors, dumps, URLs and credential names never leave this boundary.
        return reply.code(code === 'dsh_setup_changed' ? 409 : 422).send({ error: code });
      } finally {
        lifetime.close();
        busy = false;
      }
    });
  }
  route('inspect', inspect, async (data, _owner, signal) => {
    if (data.sourceProfile !== undefined)
      return (await readDshSetup(await resolveLaunch(data.runtimeId), data.sourceProfile)).view;
    const { source, adapter } = await resolveDesktop(data.runtimeId, signal);
    const { view } = await readDesktop(source);
    if (!adapter) return view;
    signal.throwIfAborted();
    if (!(await adapter.isCurrent())) throw Error('dsh_setup_changed');
    const providers = view.providers
      .filter(({ credential }) => credential !== 'missing')
      .map(({ id, models }) => ({ id, models }));
    const modelCatalog = await adapter.modelCatalog(
      { provider: view.provider, model: view.model, providers, savedModel: data.savedModel },
      signal,
    );
    return modelCatalog ? { ...view, modelCatalog } : view;
  });
  route('prepare', prepare, async (input, owner, signal) => {
    if (
      input.memberId === undefined &&
      input.sourceProfile === undefined &&
      input.runtimeId !== dshDesktopAdapterRef &&
      (await options.adapter?.().ownsDesktop())
    )
      throw Error('dsh_setup_adapter_required');
    await audit('dsh-acp-preparation', owner);
    const desktop = input.sourceProfile === undefined ? await resolveDesktop(input.runtimeId, signal) : undefined;
    const root = desktop?.source.cwd ?? resolveActiveProjectRoot();
    const existing = input.memberId ? getResolvedCats(root)[input.memberId] : undefined;
    const existingAcp = input.memberId ? getRegisteredAcpConfig(input.memberId, root) : undefined;
    if (
      input.memberId &&
      (!existing ||
        !desktop ||
        existingAcp?.command !== desktop.source.command ||
        ((existing.agentProvider ?? existingAcp.agentProvider) === dshDesktopAdapterRef &&
          input.runtimeId !== dshDesktopAdapterRef))
    )
      throw Error('dsh_setup_changed');
    const value = desktop
      ? await prepareDesktop(desktop.source, input.revision, input.provider, input.model, existing?.env?.DSH_HOME)
      : await prepareDshSetup(
          await resolveLaunch(input.runtimeId),
          input.sourceProfile!,
          input.revision,
          input.provider,
          input.model,
        );
    const adapterCurrent = desktop?.adapter?.isCurrent;
    if (adapterCurrent && !(await adapterCurrent())) throw Error('dsh_setup_changed');
    const oldest = receipts.keys().next().value;
    if (receipts.size >= 64 && oldest) receipts.delete(oldest);
    receipts.set(value.id, { owner, at: Date.now(), value, adapterCurrent });
    return {
      id: value.id,
      command: value.launch.command,
      startupArgs: value.launch.args,
      ...('env' in value.launch ? { env: value.launch.env } : {}),
      provider: value.provider,
      model: value.model,
    };
  });
  route('test', test, async (data, owner) => {
    const receipt = receipts.get(data.id);
    if (!receipt || receipt.owner !== owner || (receipt.adapterCurrent && !(await receipt.adapterCurrent())))
      throw Error('dsh_setup_expired');
    await audit('dsh-acp-connection-test', owner);
    await testDshSetup(receipt.value, { model: data.model, effort: data.effort });
    return { ok: true };
  });
}
