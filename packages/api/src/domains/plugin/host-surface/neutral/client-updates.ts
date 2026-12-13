import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ModulePluginRuntime } from '../../builtin-runtime/carriers/module-plugin-runtime.js';
import type { PluginInventoryStore } from '../../host-inventory/ports.js';
import type { PluginRuntimeConfigurationPort } from '../../manifest-configuration-projection.js';

type Request = { op: 'check' | 'current' | 'present'; input?: unknown; lease?: string };

// Only the parent that spawned this API can request a plan. The worker supplies
// policy and text, never the source grant, the install path, or a restart command.
export function createClientUpdateProvider(
  inventory: Pick<PluginInventoryStore, 'snapshot' | 'readAuthority'>,
  configuration: PluginRuntimeConfigurationPort,
  runtime: Pick<ModulePluginRuntime, 'invoke' | 'operationActivationSignal'>,
) {
  let active: { lease: string; id: string; signal: AbortSignal; assertCurrent: () => Promise<void> } | undefined;
  let generation = 0;
  return async function request({ op, input, lease }: Request) {
    if (op !== 'check') {
      if (!active || active.lease !== lease || active.signal.aborted) throw new Error('Expired update provider');
      if (op === 'present') return runtime.invoke(active.id, 'clientUpdates.present', input);
      await active.assertCurrent();
      return true;
    }

    const currentCheck = ++generation;
    active = undefined;
    const { instances, packages } = await inventory.snapshot({ currentOnly: true });
    const candidates = instances.filter((instance) => {
      if (instance.lifecycleState !== 'installed' || instance.activationState !== 'enabled') return false;
      const pkg = packages.find((item) => item.packageDigest === instance.packageDigest);
      return (
        pkg?.packageState === 'installed' &&
        pkg.pluginId === instance.pluginId &&
        (pkg.provenance?.kind === 'catalog' || pkg.provenance?.kind === 'local-archive') &&
        pkg.manifest?.runtime?.transport === 'builtin' &&
        pkg.manifest.features.some((feature) =>
          feature.resources.some((resource) => resource.type === 'host-capability' && resource.id === 'client-updates'),
        )
      );
    });
    const [provider] = candidates;
    if (!provider) return null;
    if (candidates.length !== 1) throw new Error('Ambiguous update provider');
    const id = provider.pluginInstanceId;
    const signal = runtime.operationActivationSignal(id);
    if (!signal) throw new Error('Update provider unavailable');
    const fields = packages.find((pkg) => pkg.packageDigest === provider.packageDigest)?.manifest?.configuration;
    // Read owner choices independently of the proposal and the package's own defaults.
    // A GitHub token is only needed in the worker for the release listing.
    const readSource = async () => {
      const keys = ['source', 'owner', 'repo', 'githubBase', 'manifestUrl', 'allowInsecureOrigin', 'channel'];
      const values = await Promise.all(
        keys.map(async (key) => [key, await configuration.readConfig(id, key)] as const),
      );
      const source = Object.fromEntries(values);
      if (source.source === 'generic-manifest' && fields?.some((f) => f.key === 'headers' && f.kind === 'secret')) {
        source.headers = await configuration.readSecret(id, 'headers');
      }
      return source;
    };
    const source = await readSource();
    const assertCurrent = async () => {
      const [authority, latest] = await Promise.all([inventory.readAuthority(id), readSource()]);
      const current = authority?.instance;
      if (
        currentCheck !== generation ||
        signal.aborted ||
        runtime.operationActivationSignal(id) !== signal ||
        current?.lifecycleRevision !== provider.lifecycleRevision ||
        current.packageDigest !== provider.packageDigest ||
        current.activationState !== 'enabled' ||
        current.lifecycleState !== 'installed' ||
        current.configReadiness !== 'ready' ||
        authority?.packageRecord?.packageState !== 'installed' ||
        authority.packageRecord.packageDigest !== provider.packageDigest ||
        !isDeepStrictEqual(source, latest)
      )
        throw new Error('Update provider changed');
    };
    const plan = await runtime.invoke(id, 'clientUpdates.check', input);
    await assertCurrent();
    active = { lease: randomUUID(), signal, id, assertCurrent };
    return { lease: active.lease, plan, source };
  };
}

export function listenForClientUpdates(...deps: Parameters<typeof createClientUpdateProvider>) {
  const startupId = process.env.CAT_CAFE_DESKTOP_STARTUP_ID;
  if (!startupId || !process.send) return;
  const request = createClientUpdateProvider(...deps);
  const listener = (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const {
      type,
      id,
      startupId: sender,
      op,
      input,
      lease,
    } = message as Partial<Request> & {
      type?: string;
      id?: string;
      startupId?: string;
    };
    if (type !== 'desktop:client-update' || sender !== startupId || typeof id !== 'string') return;
    if (op !== 'check' && op !== 'current' && op !== 'present') return;
    const reply = (result: object) => {
      if (process.connected) process.send?.({ type: 'desktop:client-update-result', id, ...result }, () => {});
    };
    void request({ op, input, lease }).then(
      (value) => reply({ ok: true, value }),
      () => reply({ ok: false }),
    );
  };
  process.on('message', listener);
  return () => process.off('message', listener);
}
