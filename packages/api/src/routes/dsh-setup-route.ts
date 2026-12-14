import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getRegisteredAcpConfig } from '../config/cat-config-loader.js';
import { getResolvedCats } from '../config/resolved-cats.js';
import { AuditEventTypes, getEventAuditLog } from '../domains/cats/services/orchestration/EventAuditLog.js';
import type { createAgentAdapterV2Discovery } from '../domains/plugin/declared/agent-adapter/agent-adapter-v2-discovery.js';
import { dshDesktopAdapterRef, officialDshClient } from '../domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { resolveDshDesktopHome } from '../utils/dsh-desktop-launch.js';
import { isTrustedLocalConsoleRequest } from '../utils/loopback-request.js';
import { requirePrivilegedRouteOwner } from '../utils/privileged-route-guard.js';
import type { registerAgentAccessRoutes } from './agent-adapters/agent-access-routes.js';
import type { RunDshConnectionDiagnostic } from './agent-adapters/dsh-connection-diagnostic.js';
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
const prepareSelected = selection
  .extend({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    provider: z.string().min(1).max(256),
    model: z.string().min(1).max(512),
    memberId: z.string().min(1).max(160).optional(),
  })
  .strict();
const prepare = z.union([
  prepareSelected,
  z.object({ runtimeId: z.literal(dshDesktopAdapterRef), useCurrentDesktop: z.literal(true) }).strict(),
]);
const preferences = z.object({
  model: z.string().min(1).max(512).optional(),
  effort: z.string().min(1).max(160).optional(),
});
const test = preferences.extend({ id: z.string().uuid() }).strict();
type DshSetupRequest = {
  request: FastifyRequest;
  reply: FastifyReply;
  operator: string;
  signal: AbortSignal;
  generation?: string;
};

export interface DshSetupRouteOptions {
  readDesktop?: typeof readDshDesktopSetup;
  prepareDesktop?: typeof prepareDshDesktopSetup;
  readAdapterModelCatalog?: ReturnType<typeof createAgentAdapterV2Discovery>['modelCatalog'];
  resolveLaunch?: (id: string) => DshSetupLaunch | Promise<DshSetupLaunch>;
  resolveDesktopLaunch?: (id: string) => DshDesktopSource | Promise<DshDesktopSource>;
  audit?: (target: string, owner: string) => Promise<unknown>;
  runConnection?: RunDshConnectionDiagnostic;
  readConnectionGeneration?: () => Promise<string | undefined>;
  readDetection?: ReturnType<typeof registerAgentAccessRoutes>['readDetection'];
  readDshAdapterDesktop?: ReturnType<typeof registerAgentAccessRoutes>['readDshAdapterDesktop'];
  dshDesktopOnboardingOwned?: () => Promise<boolean>;
}
export function registerDshSetupRoutes(app: FastifyInstance, options: DshSetupRouteOptions = {}) {
  async function runtimeFor(id: string, root: string, context: DshSetupRequest) {
    if (!options.readDetection) return (await discoverNativeRuntimes(root)).runtimes.find((item) => item.id === id);
    const detected = await options.readDetection(context.request, context.reply, context.operator, {}, root);
    if (detected.readiness.state !== 'ready') throw Error('dsh_setup_unavailable');
    return detected.candidates.find((item) => item.id === id);
  }
  const resolveLaunch =
    options.resolveLaunch ??
    (async (id: string, context: DshSetupRequest) => {
      const root = resolveActiveProjectRoot();
      const runtime = await runtimeFor(id, root, context);
      if (!runtime?.installed || !('acp' in runtime) || !runtime.acp || runtime.acp.transport === 'httpstream')
        throw Error('dsh_setup_custom_startup');
      return resolveDshSetupLaunch(runtime.acp.command, runtime.acp.startupArgs, root);
    });
  const resolveDesktop = async (id: string, context: DshSetupRequest): Promise<DshDesktopSource> => {
    const adapter = id.startsWith('plugin:');
    if (adapter && id !== dshDesktopAdapterRef) throw Error('dsh_setup_custom_startup');
    if (!adapter && options.resolveDesktopLaunch) return options.resolveDesktopLaunch(id);
    const cwd = resolveActiveProjectRoot();
    const runtime = adapter
      ? await options.readDshAdapterDesktop?.(context.request, context.reply, id)
      : await runtimeFor(id, cwd, context);
    if (!runtime?.installed || !('dshDesktop' in runtime) || !runtime.dshDesktop || !runtime.command)
      throw Error('dsh_setup_custom_startup');
    if (options.resolveDesktopLaunch) {
      const source = await options.resolveDesktopLaunch(id);
      if (source.command !== runtime.command) throw Error('dsh_setup_custom_startup');
      return source;
    }
    return { command: runtime.command, cwd, ...(await resolveDshDesktopHome(runtime.command)) };
  };
  const audit =
    options.audit ??
    ((target: string, owner: string) =>
      getEventAuditLog().append({
        type: AuditEventTypes.CONFIG_UPDATED,
        data: { target, operator: owner },
      }));
  const receipts = new Map<string, { owner: string; at: number; value: PreparedDshSetup; generation?: string }>();
  const assertCurrent = async ({ signal, generation }: DshSetupRequest) => {
    signal.throwIfAborted();
    if (options.readConnectionGeneration && (await options.readConnectionGeneration()) !== generation)
      throw Error('dsh_setup_changed');
    signal.throwIfAborted();
  };
  let busy = false;
  function route<T>(
    action: string,
    schema: z.ZodType<T>,
    handler: (data: T, context: DshSetupRequest) => Promise<unknown>,
  ) {
    app.post(`/api/cats/dsh-setup/${action}`, async (request, reply) => {
      // The Web app reverse-proxies /api in the supported local topology, so proxy forwarding
      // headers are expected. Trusted-local = loopback peer + loopback Host + loopback origin.
      if (!isTrustedLocalConsoleRequest(request)) return reply.code(403).send({ error: 'dsh_setup_local_only' });
      const owner = requirePrivilegedRouteOwner(request, reply, { surface: 'DSH setup' });
      if (!owner.ok) return owner.response;
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) {
        request.log.warn(
          { event: 'dsh_setup_failed', action, code: 'dsh_setup_invalid_request', operator: owner.userId },
          '[F118] DSH setup request rejected',
        );
        return reply.code(400).send({ error: 'dsh_setup_invalid_request' });
      }
      if (busy) return reply.code(409).send({ error: 'dsh_setup_busy' });
      busy = true;
      const lifetime = requestLifetime(request, reply);
      try {
        const generation = await options.readConnectionGeneration?.();
        if (options.readConnectionGeneration && !generation) throw Error('dsh_setup_unavailable');
        for (const [id, receipt] of receipts) if (Date.now() - receipt.at > 10 * 60_000) receipts.delete(id);
        return await handler(parsed.data, {
          request,
          reply,
          operator: owner.userId,
          signal: lifetime.signal,
          generation,
        });
      } catch (error) {
        const code =
          error instanceof Error && /^dsh_[a-z_]+$/.test(error.message) ? error.message : 'dsh_setup_unavailable';
        request.log.warn(
          {
            event: 'dsh_setup_failed',
            action,
            code,
            runtimeId: (parsed.data as { runtimeId?: unknown }).runtimeId,
            operator: owner.userId,
            httpStatus: code === 'dsh_setup_changed' ? 409 : 422,
          },
          '[F118] DSH setup failed',
        );
        // Raw DSH errors, dumps, URLs and credential names never leave this boundary.
        return reply.code(code === 'dsh_setup_changed' ? 409 : 422).send({ error: code });
      } finally {
        lifetime.close();
        busy = false;
      }
    });
  }
  const inspect = selection.extend({
    savedModel: z.union([z.string().max(512), z.tuple([z.string().max(256), z.string().max(512)])]).optional(),
  });
  route('inspect', inspect, async (data, context) => {
    if (data.sourceProfile !== undefined) {
      const launch = await resolveLaunch(data.runtimeId, context);
      await assertCurrent(context);
      const { view } = await readDshSetup(launch, data.sourceProfile);
      await assertCurrent(context);
      return view;
    }
    const desktop = await resolveDesktop(data.runtimeId, context);
    await assertCurrent(context);
    const { view } = await (options.readDesktop ?? readDshDesktopSetup)(desktop);
    await assertCurrent(context);
    if (data.runtimeId !== dshDesktopAdapterRef || !options.readAdapterModelCatalog) return view;
    const providers = view.providers
      .filter(({ credential }) => credential !== 'missing')
      .map(({ id, models }) => ({ id, models }));
    const modelCatalog = await options.readAdapterModelCatalog(
      officialDshClient,
      { provider: view.provider, model: view.model, providers, savedModel: data.savedModel },
      { catalog: officialDshClient },
    );
    await assertCurrent(context);
    return modelCatalog ? { ...view, modelCatalog } : view;
  });
  route('prepare', prepare, async (input, context) => {
    const selected = 'revision' in input ? input : undefined;
    if (
      selected?.memberId === undefined &&
      selected?.sourceProfile === undefined &&
      input.runtimeId !== dshDesktopAdapterRef &&
      (await options.dshDesktopOnboardingOwned?.())
    )
      throw Error('dsh_setup_adapter_required');
    await audit('dsh-acp-preparation', context.operator);
    let value: PreparedDshSetup;
    if (selected?.sourceProfile !== undefined) {
      if (selected.memberId) throw Error('dsh_setup_changed');
      const launch = await resolveLaunch(input.runtimeId, context);
      await assertCurrent(context);
      value = await prepareDshSetup(
        launch,
        selected.sourceProfile,
        selected.revision,
        selected.provider,
        selected.model,
      );
    } else {
      const desktop = await resolveDesktop(input.runtimeId, context);
      const memberId = selected?.memberId;
      const existing = memberId ? getResolvedCats(desktop.cwd)[memberId] : undefined;
      const existingAcp = memberId ? getRegisteredAcpConfig(memberId, desktop.cwd) : undefined;
      if (
        memberId &&
        (!existing ||
          existingAcp?.command !== desktop.command ||
          ((existing.agentProvider ?? existingAcp.agentProvider) === dshDesktopAdapterRef &&
            input.runtimeId !== dshDesktopAdapterRef))
      )
        throw Error('dsh_setup_changed');
      await assertCurrent(context);
      value = await (options.prepareDesktop ?? prepareDshDesktopSetup)(
        desktop,
        selected?.revision,
        selected?.provider,
        selected?.model,
        existing?.env?.DSH_HOME,
      );
    }
    const oldest = receipts.keys().next().value;
    if (receipts.size >= 64 && oldest) receipts.delete(oldest);
    await assertCurrent(context);
    receipts.set(value.id, { owner: context.operator, at: Date.now(), value, generation: context.generation });
    return {
      id: value.id,
      command: value.launch.command,
      startupArgs: value.launch.args,
      ...('env' in value.launch ? { env: value.launch.env } : {}),
      provider: value.provider,
      model: value.model,
    };
  });
  route('test', test, async (data, context) => {
    const { operator: owner, generation } = context;
    const receipt = receipts.get(data.id);
    if (!receipt || receipt.owner !== owner) throw Error('dsh_setup_expired');
    if (receipt.generation !== generation) throw Error('dsh_setup_changed');
    await audit('dsh-acp-connection-test', owner);
    if (!options.runConnection) throw Error('dsh_setup_unavailable');
    await testDshSetup(
      receipt.value,
      { model: data.model, effort: data.effort },
      options.runConnection,
      context.signal,
      () => assertCurrent(context),
    );
    return { ok: true };
  });
}
