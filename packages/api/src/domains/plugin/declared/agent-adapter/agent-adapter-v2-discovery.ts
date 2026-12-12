import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import {
  type AgentAdapterEntry,
  type AgentAdapterOperation,
  agentAccessModelCatalogSchema,
  agentAdapterAccount,
  agentAdapterCatalog,
  agentAdapterDescription,
  agentAdapterDetection,
  agentAdapterOptions,
  parseAgentAdapterQuota,
} from '@clowder-ai/agent-contract';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveMemberEnvironment } from '../../../../config/member-environment.js';
import { uncachedCatalogGenerationPrefix } from '../../../../routes/runtime-catalog-probe.js';
import { sessionImplementationKey } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import type { PluginInstanceRecord, PluginPackageProvenance, PluginPackageRecord } from '../../host-inventory/types.js';
import type { AdapterCatalogIdentity, AgentAdapterAccountScope } from '../agent-adapter-access.js';
import { matchesOfficialAgentCatalog } from '../agent-adapter-official-clients.js';
import type { CallOptions, Ref, SelectedTransport } from './agent-adapter-access.js';
import { readAgentDirectoryEnvironment } from './agent-file-resources.js';
import { type AccountSlot, agentAdapterAccountContext } from './portable-agent-adapter-scope.js';
import { isVerifiedAgentArchive } from './verified-agent-archive.js';

export function createAgentAdapterV2Discovery({
  active,
  invoke,
  discoveryTransport,
}: {
  active(ref: Ref): Promise<
    | {
        instance: PluginInstanceRecord;
        entry: AgentAdapterEntry;
        lifetime: AbortSignal;
        provenance?: PluginPackageProvenance;
        packageRecord?: PluginPackageRecord;
      }
    | undefined
  >;
  invoke(
    ref: Ref,
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    options: CallOptions,
  ): Promise<unknown>;
  discoveryTransport(ref: Ref, lifetime: AbortSignal): SelectedTransport | undefined;
}) {
  async function officialContribution(ref: Ref, catalog?: AdapterCatalogIdentity) {
    const current = await active(ref);
    if (!current || !('clientId' in current.entry)) return;
    const selection = discoveryTransport(ref, current.lifetime);
    if (!selection || (catalog && !matchesOfficialAgentCatalog(catalog, current.provenance))) {
      throw new ExternalPluginRuntimeError(
        'INSTANCE_NOT_RUNNABLE',
        'Agent adapter is outside the active official catalog',
      );
    }
    return { current, selection };
  }

  return {
    async detectWithBinding(
      ref: Ref,
      options?: { refresh?: boolean; signal?: AbortSignal; catalog?: AdapterCatalogIdentity },
    ) {
      const current = await active(ref);
      if (!current) return;
      const selection = discoveryTransport(ref, current.lifetime);
      if (!selection || (options?.catalog && !matchesOfficialAgentCatalog(options.catalog, current.provenance))) {
        throw new ExternalPluginRuntimeError(
          'INSTANCE_NOT_RUNNABLE',
          'Agent adapter is outside the active official catalog',
        );
      }
      const detection = agentAdapterDetection.parse(
        await invoke(
          ref,
          'detect',
          { refresh: options?.refresh ?? false },
          {
            signal: options?.signal,
            lifetime: current.lifetime,
            transportFor: () => selection,
          },
        ),
      );
      const { pluginInstanceId, packageDigest, lifecycleRevision } = current.instance;
      return {
        ...detection,
        binding: { ref: sessionImplementationKey(ref), pluginInstanceId, packageDigest, lifecycleRevision },
      };
    },
    async describe(ref: Ref, signal?: AbortSignal) {
      return agentAdapterDescription.parse(await invoke(ref, 'describe', {}, { signal }));
    },
    async detect(ref: Ref, signal?: AbortSignal) {
      return agentAdapterDetection.parse(
        await invoke(ref, 'detect', {}, { signal, transportFor: (lifetime) => discoveryTransport(ref, lifetime) }),
      );
    },
    async modelCatalog(
      ref: Ref,
      input: Readonly<Record<string, unknown>>,
      options: { catalog: AdapterCatalogIdentity },
    ) {
      const resolved = await officialContribution(ref, options.catalog);
      if (!resolved?.current.entry.operations.includes('catalog')) return;
      return agentAccessModelCatalogSchema.parse(
        await invoke(ref, 'catalog', input, {
          lifetime: resolved.current.lifetime,
          transportFor: () => resolved.selection,
        }),
      );
    },
    async loginPlan(ref: Ref, options: { catalog: AdapterCatalogIdentity; signal: AbortSignal }) {
      const resolved = await officialContribution(ref, options.catalog);
      if (!resolved?.current.entry.operations.includes('login'))
        throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter has no active login operation');
      const { current, selection } = resolved;
      const signal = AbortSignal.any(
        [options.signal, current.lifetime, selection.signal].filter((candidate) => candidate !== undefined),
      );
      const args = await invoke(
        ref,
        'login',
        {},
        {
          signal,
          lifetime: current.lifetime,
          transportFor: () => selection,
        },
      );
      return { args, signal };
    },
    async quotaAdapter(ref: Ref) {
      const current = await active(ref);
      if (
        !current ||
        !current.entry.operations.includes('quota') ||
        !discoveryTransport(ref, current.lifetime)?.withAccount ||
        current.provenance?.kind !== 'catalog'
      )
        return;
      const { catalogId, packageName } = current.provenance;
      return { ref, catalog: { catalogId, packageName }, lifecycleRevision: current.instance.lifecycleRevision };
    },
    async quota(
      ref: Ref,
      options?: {
        signal?: AbortSignal;
        account?: AgentAdapterAccountScope;
        catalog?: AdapterCatalogIdentity;
        quotaTimeoutMs?: number;
      },
    ) {
      const resolved = await officialContribution(ref, options?.catalog);
      if (!resolved)
        throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter has no active quota operation');
      const { current, selection } = resolved;
      const transport = options?.account ? selection.withAccount?.(options.account) : selection.transport;
      if (!transport) {
        throw new ExternalPluginRuntimeError(
          'INSTANCE_NOT_RUNNABLE',
          'Agent adapter has no authorized account operation',
        );
      }
      const observation = parseAgentAdapterQuota(
        await invoke(
          ref,
          'quota',
          {},
          {
            signal: options?.signal,
            lifetime: current.lifetime,
            transportFor: () => ({ ...selection, transport }),
            quotaTimeoutMs: options?.quotaTimeoutMs,
          },
        ),
      );
      if (!observation.success) {
        throw new ExternalPluginRuntimeError(
          'PROTOCOL_VIOLATION',
          'Agent adapter returned an invalid quota observation',
        );
      }
      const { pluginInstanceId, packageDigest, lifecycleRevision } = current.instance;
      return {
        observation: observation.data,
        binding: { ref: sessionImplementationKey(ref), pluginInstanceId, packageDigest, lifecycleRevision },
      };
    },
    async catalogGeneration(ref: Ref, cwd?: string, configurationOnly = false) {
      const current = await active(ref);
      if (!current?.entry.operations.includes('catalog')) return;
      const selection = discoveryTransport(ref, current.lifetime);
      if (!selection || (configurationOnly && !selection.catalogFromConfig)) return;
      return generationOfCatalog(current, cwd);
    },
    async catalog(
      ref: Ref,
      target: { cwd: string; command?: string; model?: string; generation?: string; catId?: string },
      signal?: AbortSignal,
    ) {
      const current = await active(ref);
      if (
        !current?.entry.operations.includes('catalog') ||
        (target.generation && (await generationOfCatalog(current, target.cwd)) !== target.generation)
      )
        return;
      const selection = discoveryTransport(ref, current.lifetime);
      if (!selection) return;
      const command = target.command ?? selection.catalogCommand;
      if (!command && !selection.catalogFromConfig && !selection.catalogSelfContained) return;
      const params: Record<string, unknown> = target.model === undefined ? {} : { model: target.model };
      if (target.catId && selection.catalogSelfContained && 'launchPlan' in current.entry) {
        const member = catRegistry.tryGet(target.catId)?.config;
        const acp =
          member?.carrier === 'acp'
            ? getRegisteredAcpConfig(target.catId, target.cwd, { persistMigrations: false })
            : undefined;
        // Only a verified, bound adapter can read its declared home. The browser supplies no path or args.
        if (member && acp && (member.agentProvider ?? acp.agentProvider) === sessionImplementationKey(ref)) {
          for (const { executable } of current.entry.launchPlan ?? []) {
            if (executable.source !== 'packageNode') continue;
            const key = executable.nativeInput?.registeredAcp?.homeEnvironment;
            if (!key) continue;
            const override = member.env?.[key];
            const raw = override && resolveMemberEnvironment({ [key]: override })[key];
            const home = raw && (await readAgentDirectoryEnvironment([key], () => raw, true))[key];
            if (override && !home)
              return { status: 'unavailable' as const, models: [], message: 'model_catalog_not_configured' };
            params.registeredAcp = { ...(home && { home }), args: acp.startupArgs ?? [] };
            break;
          }
        }
      }
      return agentAdapterCatalog.parse(
        await invoke(ref, 'catalog', params, {
          signal,
          lifetime: current.lifetime,
          transportFor: () => selection,
          hostContext: { action: 'catalog', cwd: target.cwd, command },
        }),
      );
    },
    async options(ref: Ref, input: { model?: string; refresh?: boolean; account?: AccountSlot }, signal?: AbortSignal) {
      const current = await active(ref);
      if (!current || !current.entry.operations.includes('options')) return;
      return agentAdapterOptions.parse(
        await invoke(
          ref,
          'options',
          {
            model: input.model,
            fresh: input.refresh ?? false,
            ...(input.account ? { account: agentAdapterAccountContext(ref, input.account) } : {}),
          },
          {
            signal,
            lifetime: current.lifetime,
            ...(!input.account && current.entry.operations.includes('catalog')
              ? { transportFor: (lifetime) => discoveryTransport(ref, lifetime) }
              : {}),
          },
        ),
      );
    },
    async account(ref: Ref, slot: AccountSlot, signal?: AbortSignal) {
      const context = agentAdapterAccountContext(ref, slot);
      const plan = agentAdapterAccount.parse(await invoke(ref, 'account', context, { signal }));
      return { ...context, ...plan };
    },
  };
}

async function generationOfCatalog(
  {
    instance,
    entry,
    packageRecord,
  }: {
    instance: PluginInstanceRecord;
    entry: AgentAdapterEntry;
    packageRecord?: PluginPackageRecord;
  },
  cwd?: string,
) {
  const { pluginInstanceId, packageDigest, lifecycleRevision } = instance;
  const generation = JSON.stringify([pluginInstanceId, packageDigest, lifecycleRevision]);
  if (
    !cwd ||
    !('catalogConfigInputs' in entry) ||
    !entry.catalogConfigInputs ||
    !packageRecord ||
    !isVerifiedAgentArchive({ instance, packageRecord }, entry)
  )
    return uncachedCatalogGenerationPrefix + generation;

  const metadata = await Promise.all(
    entry.catalogConfigInputs.map(async ({ home, path }) => {
      const override = home?.overrideEnv && process.env[home.overrideEnv];
      const base = home ? override || join(homedir(), home.directory) : cwd;
      // A native child and a Host config reader can resolve a relative override from different directories.
      if (!isAbsolute(base) || (process.platform === 'win32' && parse(base).root.length === 1))
        return { reusable: false, key: [base, path] };
      const file = resolve(base, path);
      const info = await lstat(file, { bigint: true }).catch(() => undefined);
      return {
        reusable: !info?.isSymbolicLink(),
        key: info ? [file, info.mode, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String) : [file],
      };
    }),
  );
  const revision = generation + ':' + createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
  return metadata.every(({ reusable }) => reusable) ? revision : uncachedCatalogGenerationPrefix + revision;
}
