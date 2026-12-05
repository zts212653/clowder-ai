import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseAgentAdapterDetection } from '@clowder-ai/agent-contract';
import { inspectDshNativeLaunch } from '../../../../config/native-accounts/dsh-installation.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { isCliPlainTextResult, spawnCli } from '../../../../utils/cli-spawn.js';
import { resolveWindowsSpawnPlan } from '../../../../utils/cli-spawn-win.js';
import type { SessionImplementationRegistry } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import type { ModulePluginRuntime } from '../../builtin-runtime/carriers/module-plugin-runtime.js';
import type { PluginInventoryStore } from '../../host-inventory/ports.js';
import type { PluginPackageProvenance } from '../../host-inventory/types.js';
import { readApprovedAgentArchive } from '../agent-adapter-archive-identity.js';
import {
  agyAdapter,
  agyAdapterRef,
  agyMcpAdapterDigest,
  codexAdapter,
  kimiAdapter,
  matchesOfficialAgyNativeSource,
  matchesOfficialKimiSource,
  matchesOfficialSavedAgyAcpSource,
  matchesScopedCodexSource,
} from '../agent-adapter-official-clients.js';
import { dshCliAcpAdapterDigest, dshPluginId, matchesOfficialDshSource } from '../official-dsh-adapter.js';

const claudeAdapter = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
const nativeClients = [
  {
    pluginId: dshPluginId,
    contributionId: 'dsh',
    command: 'dsh',
    matches: (source: PluginPackageProvenance | undefined, digest: string) =>
      digest === dshCliAcpAdapterDigest && matchesOfficialDshSource(source, digest),
  },
  { ...kimiAdapter, command: 'kimi', matches: matchesOfficialKimiSource },
  {
    ...agyAdapter,
    command: 'agy',
    matches: (source: PluginPackageProvenance | undefined, digest: string) =>
      matchesOfficialAgyNativeSource(source, digest) || matchesOfficialSavedAgyAcpSource(source, digest),
  },
  {
    ...codexAdapter,
    command: 'codex',
    matches: (source: PluginPackageProvenance | undefined, digest: string) =>
      matchesScopedCodexSource(source, digest) ||
      matchesOfficialDiscoverySource(codexAdapter.pluginId, codexAdapter.packageName, source, digest),
  },
  {
    ...claudeAdapter,
    command: 'claude',
    matches: (source: PluginPackageProvenance | undefined, digest: string) =>
      matchesOfficialDiscoverySource(claudeAdapter.pluginId, '@clowder-ai/agent-claude-code', source, digest),
  },
];

const discoveryArchives = new Map([
  [
    'sha512-+eQA6quQQzKb7EACNmWBYX2eU5EzBPsnE6u5irFLVSrxc/Le3lFnezcjUbF0WL8N4Q6++rjjC8L9RX922XvzkA==',
    claudeAdapter.pluginId,
  ],
  [
    'sha512-PELJjju5nFEhNNWzHwWR7CFnSz8/CU0BJUkomNMf6n8uf7ENUnOXRwMR/JU4NUcuKQEXKRtR8XJBZhseiyhoSA==',
    codexAdapter.pluginId,
  ],
  [
    'sha512-TdIsSWJNo/Z7VIn5nTe//IOfBYF5NVl6XCPBK07dy53ibgo2YMjZU4yOAG3Iip45ASRag0S69rkbH9HgH2q4DA==',
    codexAdapter.pluginId,
  ],
  [
    'sha512-wAnbBIcOb73/KLMGObk5ltJb8pVyIeeDA7z0147e87r7oJD/odCcg6hfSVjYOeztB8/8GMtCxtSGTrLbJcGiEQ==',
    claudeAdapter.pluginId,
  ],
  [
    'sha512-uD2JX/MlKolXQ2EhcuF7Ul05zfXNgju57a5po6EKWGDxYSEHpI/Y5jpFvlv9AKIx6CDTnxQbqiGVXou6vrmRYQ==',
    claudeAdapter.pluginId,
  ],
]);

function matchesOfficialDiscoverySource(
  catalogId: string,
  packageName: string,
  source: PluginPackageProvenance | undefined,
  digest: string,
) {
  return (
    source?.packageName === packageName &&
    ((source.kind === 'catalog' && source.catalogId === catalogId) ||
      (source.kind === 'local-archive' && discoveryArchives.get(digest) === catalogId))
  );
}

async function inspectVersion(commandName: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const command = resolveCliCommand(commandName);
  if (!command) return { status: 'not-installed' } as const;
  if (commandName === 'dsh') {
    const { command: executable, args } =
      process.platform === 'win32'
        ? resolveWindowsSpawnPlan(command, ['--profile', 'acp'])
        : { command, args: ['--profile', 'acp'] };
    if (!inspectDshNativeLaunch({ command: executable, args, env: {}, projectRoot: process.cwd() }))
      return { status: 'unavailable', reason: 'dsh_standalone_acp_unverified' } as const;
  }
  const home = await mkdtemp(join(resolve(tmpdir()), 'agent-version-probe-'));
  try {
    for await (const result of spawnCli({
      command,
      args: ['--version'],
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? null,
        ComSpec: process.env.ComSpec ?? null,
        PATHEXT: process.env.PATHEXT ?? null,
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home,
        XDG_DATA_HOME: home,
        XDG_CACHE_HOME: home,
        TEMP: home,
        TMP: home,
        TMPDIR: home,
      },
      signal,
      timeoutMs: 8_000,
      bindExecutionOwner: false,
      inheritParentEnv: false,
      outputMode: 'plainText',
      assertLaunchCurrent: () => signal.throwIfAborted(),
    })) {
      if (!isCliPlainTextResult(result) || result.exitCode !== 0) continue;
      const version = /\b\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\b/.exec(result.stdout || result.stderr)?.[0];
      if (version) return { status: 'ready', version } as const;
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 2 });
  }
  return { status: 'unavailable', reason: 'native_version_probe_failed' } as const;
}

export function createOfficialNativeAdapterDetection(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<ModulePluginRuntime, 'agentAdapterV1' | 'invoke' | 'operationActivationSignal'> &
    Partial<Pick<ModulePluginRuntime, 'agentAdapterV1PackageRoot'>>,
  inspect = inspectVersion,
) {
  return async (ref: { pluginId: string; contributionId: string }, signal: AbortSignal, refresh = false) => {
    const client = nativeClients.find(
      ({ pluginId, contributionId }) => pluginId === ref.pluginId && contributionId === ref.contributionId,
    );
    if (!client) return;
    const authority = await inventory.readCurrentAuthority(ref.pluginId);
    const instance = authority?.instance;
    const record = authority?.packageRecord;
    if (
      instance?.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.runtimeState !== 'healthy' ||
      record?.pluginId !== ref.pluginId ||
      record.packageDigest !== instance.packageDigest
    )
      return;
    const { pluginInstanceId, packageDigest, lifecycleRevision } = instance;
    const approvedDigest = readApprovedAgentArchive(
      { instance, packageRecord: record },
      runtime.agentAdapterV1PackageRoot?.(pluginInstanceId, packageDigest),
    );
    if (!client.matches(record.provenance, approvedDigest)) return;
    const lifetime = runtime.operationActivationSignal(pluginInstanceId);
    if (
      lifetime?.aborted !== false ||
      runtime.agentAdapterV1(pluginInstanceId, packageDigest)?.id !== ref.contributionId
    )
      return;

    const operation = AbortSignal.any([signal, lifetime, AbortSignal.timeout(10_000)]);
    operation.throwIfAborted();
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    const aborted = new Promise<never>((_, reject) => {
      subscription = addAbortListener(operation, () => reject(operation.reason));
    });
    const response = await Promise.race([
      runtime.invoke(
        pluginInstanceId,
        'detect',
        { refresh },
        {
          signal: operation,
          nativeRuntime: {
            inspect: (request) => inspect(client.command, AbortSignal.any([operation, request])),
          },
        },
      ),
      aborted,
    ]).finally(() => subscription?.[Symbol.dispose]());
    operation.throwIfAborted();

    const current = (await inventory.readCurrentAuthority(ref.pluginId))?.instance;
    if (
      current?.pluginInstanceId !== pluginInstanceId ||
      current.packageDigest !== packageDigest ||
      current.lifecycleRevision !== lifecycleRevision ||
      current.activationState !== 'enabled' ||
      current.runtimeState !== 'healthy' ||
      runtime.operationActivationSignal(pluginInstanceId) !== lifetime
    )
      return;
    const detection = parseAgentAdapterDetection(response);
    if (!detection.success) return;
    const candidates = detection.data.candidates.filter(({ id }) => id === ref.contributionId);
    return { candidates, binding: { ...ref, pluginInstanceId, packageDigest, lifecycleRevision } };
  };
}

/** Expose only the AGY carriers the current, verified package can execute. */
export function createOfficialAgyMemberReader(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<ModulePluginRuntime, 'agentAdapterV1' | 'operationActivationSignal'> &
    Partial<Pick<ModulePluginRuntime, 'agentAdapterV1PackageRoot'>>,
  registry: Pick<SessionImplementationRegistry, 'has'> | undefined,
) {
  return async () => {
    if (!registry?.has(agyAdapter)) return;
    const authority = await inventory.readCurrentAuthority(agyAdapter.pluginId);
    const instance = authority?.instance;
    const record = authority?.packageRecord;
    if (
      instance?.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.runtimeState !== 'healthy' ||
      record?.pluginId !== agyAdapter.pluginId ||
      record.packageDigest !== instance.packageDigest
    )
      return;
    const { pluginInstanceId, packageDigest, lifecycleRevision } = instance;
    const approvedDigest = readApprovedAgentArchive(
      { instance, packageRecord: record },
      runtime.agentAdapterV1PackageRoot?.(pluginInstanceId, packageDigest),
    );
    const officialAcp =
      matchesOfficialSavedAgyAcpSource(record.provenance, approvedDigest) ||
      (approvedDigest === agyMcpAdapterDigest && matchesOfficialAgyNativeSource(record.provenance, approvedDigest));
    if (!officialAcp && !matchesOfficialAgyNativeSource(record.provenance, approvedDigest)) return;
    if (
      runtime.agentAdapterV1(pluginInstanceId, packageDigest)?.id !== agyAdapter.contributionId ||
      runtime.operationActivationSignal(pluginInstanceId)?.aborted !== false ||
      !registry.has(agyAdapter)
    )
      return;
    return {
      ...agyAdapter,
      id: agyAdapter.contributionId,
      ref: agyAdapterRef,
      name: record.manifest?.name ?? 'AGY',
      available: true,
      agyCarriers: officialAcp ? (['native', 'acp'] as const) : (['native'] as const),
      binding: { pluginInstanceId, packageDigest, lifecycleRevision },
    } as const;
  };
}
