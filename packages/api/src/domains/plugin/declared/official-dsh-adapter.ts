import { addAbortListener } from 'node:events';
import { normalize } from 'node:path';
import {
  type AgentAccessDetection,
  agentAccessModelCatalogSchema,
  parseAgentAdapterDetection,
} from '@clowder-ai/agent-contract';
import { dshDesktopL0Compatibility, findDshDesktopCommands } from '../../../utils/dsh-desktop-launch.js';
import { pathsEqual } from '../../../utils/project-path.js';
import type { ModulePluginRuntime } from '../builtin-runtime/carriers/module-plugin-runtime.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginPackageProvenance } from '../host-inventory/types.js';

export const dshDesktopAdapterRef = 'plugin:official.agent-dsh/dsh';
export const dshPluginId = 'official.agent-dsh';
export const dshCliAcpAdapterDigest =
  'sha512-N/VpR/scCscT1ezJ61yQ3LF1K0k7F36AW892BQFnpD1cXNiEN9bMiWslX4DacVh/B9LniUWzS1eRacXj03wkwA==';
const dshPackageName = '@clowder-ai/agent-dsh';
const contributionId = 'dsh';
export const dshStdioArchiveDigests: ReadonlySet<string> = new Set([
  dshCliAcpAdapterDigest,
  'sha512-dROZMu05ftYVoNOX06z07V2ETZ26XjWvmLoAQocyk2Vpu5/VLXJkmiLrEN7bpg+u04VyDnn0KAR92tir2HOhsw==',
  'sha512-iPbK47+6qHc/BusQX1D8Jr9MedPNqWhwbDOnAmQz0t/WJklDlG8oVGbuarmPi0lskApmwLQiQDQhr5yijb1yfA==',
  'sha512-85yFe1vPDWdeMMwt4WSk1lENfQ0Yao0rIjL4VLtyrxxMQq82sKFvqkvsN9d73YWoxl9S/yCMeKIWbDTn+LzvMg==',
]);

// Exact Owner-installed archives already reviewed in the Windows Runtime lane.
const approvedArchives = new Set([
  'sha512-RCizrilKZxGxU4nQX4SvhlJ4//7wphwHZ0QZznYRs7Zbhzhr6ua6Qf6UMnf7EING6d6/xn8SPiS6v/RHn94bGQ==',
  'sha512-+Lr0Ims0+r4qLWmoNlrYx1/OFXKypj7NqTexOqgXfdX8TJfQSj9vXWNOWZK/UR0v/n8mJ91/kwRlibgjb/k4cg==',
  'sha512-i5m/uoXoMQneEPicy3SCHNMROmYfZFFqMv8/I+ZrV2kwZGRArXKb79vGGi5M/uEoq63xAq+YfhfPjpu43b6RnA==',
  ...dshStdioArchiveDigests,
]);

export function matchesOfficialDshSource(source: PluginPackageProvenance | undefined, digest: string) {
  return (
    source?.packageName === dshPackageName &&
    ((source.kind === 'catalog' && source.catalogId === dshPluginId) ||
      (source.kind === 'local-archive' && approvedArchives.has(digest)))
  );
}

export async function findDesktop() {
  if (process.platform !== 'win32') return { state: { status: 'unavailable', reason: 'dsh_windows_only' } } as const;
  const commands = await findDshDesktopCommands();
  const [command] = commands;
  if (!command) return { state: { status: 'not-installed' } } as const;
  if (commands.length > 1) return { state: { status: 'unavailable', reason: 'dsh_setup_desktop_ambiguous' } } as const;
  const startupArgs = ['--profile', 'acp'];
  const compatibility = dshDesktopL0Compatibility(command, startupArgs);
  if (!compatibility?.supported)
    return { state: { status: 'unavailable', reason: 'dsh_desktop_version_unsupported' } } as const;
  return { command, startupArgs, state: { status: 'ready', version: compatibility.desktopVersion } } as const;
}

export function createOfficialDshAdapter({
  inventory,
  runtime,
  locateDesktop = findDesktop,
}: {
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>;
  runtime: Pick<ModulePluginRuntime, 'agentAdapterV1' | 'invoke' | 'operationActivationSignal'>;
  locateDesktop?: typeof findDesktop;
}) {
  async function trustedInstallation() {
    const authority = await inventory.readCurrentAuthority(dshPluginId);
    const instance = authority?.instance;
    const record = authority?.packageRecord;
    if (
      instance?.lifecycleState === 'installed' &&
      record?.pluginId === dshPluginId &&
      record.packageDigest === instance.packageDigest &&
      matchesOfficialDshSource(record.provenance, instance.packageDigest)
    )
      return instance;
  }

  async function observe(signal: AbortSignal, refresh = false, expectedCommand?: string) {
    signal.throwIfAborted();
    const instance = await trustedInstallation();
    if (!instance) return { ownsDesktop: false } as const;
    const desktop = await locateDesktop();
    signal.throwIfAborted();
    if (!desktop.command || (expectedCommand && !pathsEqual(normalize(desktop.command), normalize(expectedCommand))))
      return { ownsDesktop: false } as const;
    if (instance.activationState !== 'enabled' || instance.runtimeState !== 'healthy')
      return { ownsDesktop: true } as const;
    const lifetime = runtime.operationActivationSignal(instance.pluginInstanceId);
    if (!lifetime || lifetime.aborted) return { ownsDesktop: true } as const;

    const isCurrent = async () => {
      const current = await trustedInstallation();
      return (
        current?.activationState === 'enabled' &&
        current.runtimeState === 'healthy' &&
        current.pluginInstanceId === instance.pluginInstanceId &&
        current.packageDigest === instance.packageDigest &&
        current.lifecycleRevision === instance.lifecycleRevision &&
        runtime.operationActivationSignal(current.pluginInstanceId) === lifetime &&
        !lifetime.aborted
      );
    };

    const declaration = runtime.agentAdapterV1(instance.pluginInstanceId, instance.packageDigest);
    if (declaration?.id !== contributionId || !(await isCurrent())) return { ownsDesktop: true } as const;
    const invoke = async (
      action: 'detect' | 'modelCatalog',
      input: Readonly<Record<string, unknown>>,
      request: AbortSignal,
    ) => {
      if (!(await isCurrent())) throw Error('dsh_setup_changed');
      const operation = AbortSignal.any([request, lifetime, AbortSignal.timeout(10_000)]);
      operation.throwIfAborted();
      let aborted: ReturnType<typeof addAbortListener> | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        aborted = addAbortListener(operation, () => reject(operation.reason));
      });
      const value = await Promise.race([
        runtime.invoke(
          instance.pluginInstanceId,
          action,
          input,
          action === 'detect'
            ? {
                signal: operation,
                nativeRuntime: {
                  async inspect(inspection) {
                    inspection.throwIfAborted();
                    return desktop.state;
                  },
                },
              }
            : operation,
        ),
        cancelled,
      ]).finally(() => aborted?.[Symbol.dispose]());
      operation.throwIfAborted();
      if (!(await isCurrent())) throw Error('dsh_setup_changed');
      return value;
    };
    const value = await invoke('detect', { refresh }, signal);
    const detection = parseAgentAdapterDetection(value);
    if (
      !detection.success ||
      !detection.data.candidates.some(({ id, state }) => id === contributionId && state.status === 'ready')
    )
      return { ownsDesktop: true } as const;
    const candidate = {
      id: dshDesktopAdapterRef,
      label: 'DSH Desktop (Agent Adapter)',
      clientId: 'acp',
      installed: true,
      command: desktop.command,
      dshDesktop: true,
      dshSetupSupported: true,
      models: [],
      acp: {
        command: desktop.command,
        startupArgs: [...desktop.startupArgs],
        transport: 'stdio',
        agentProvider: dshDesktopAdapterRef,
      },
    } satisfies AgentAccessDetection['candidates'][number];
    return {
      ownsDesktop: true,
      candidate,
      detection: detection.data,
      binding: {
        pluginId: dshPluginId,
        contributionId,
        pluginInstanceId: instance.pluginInstanceId,
        packageDigest: instance.packageDigest,
        lifecycleRevision: instance.lifecycleRevision,
      },
      isCurrent,
      async modelCatalog(input: Readonly<Record<string, unknown>>, request: AbortSignal) {
        if (!declaration.operations.includes('modelCatalog')) return;
        return agentAccessModelCatalogSchema.parse(await invoke('modelCatalog', input, request));
      },
    } as const;
  }

  return {
    observe,
    async ownsDesktop() {
      return Boolean((await trustedInstallation()) && (await locateDesktop()).command);
    },
  };
}

export type OfficialDshAdapter = ReturnType<typeof createOfficialDshAdapter>;
