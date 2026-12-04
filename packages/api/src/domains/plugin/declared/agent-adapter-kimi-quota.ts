import { addAbortListener } from 'node:events';
import { parseAgentAdapterQuota } from '@clowder-ai/agent-contract';
import { resolveKimiQuotaExecutionOwner } from '../../../config/kimi-quota-identity.js';
import { captureTerminalInteraction } from '../../../utils/capture-terminal-interaction.js';
import { resolveCliCommand } from '../../../utils/cli-resolve.js';
import type { ModulePluginRuntime } from '../builtin-runtime/carriers/module-plugin-runtime.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import { kimiAdapter, matchesOfficialKimiSource } from './agent-adapter-official-clients.js';

export function createKimiAdapterQuotaReader(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<ModulePluginRuntime, 'agentAdapterV1' | 'invoke' | 'operationActivationSignal'>,
  capture = captureTerminalInteraction,
) {
  async function active(catalog: { catalogId: string; packageName: string; packageDigest: string }) {
    const authority = await inventory.readCurrentAuthority(kimiAdapter.pluginId);
    const instance = authority?.instance;
    const packageRecord = authority?.packageRecord;
    const source = packageRecord?.provenance;
    if (
      instance?.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.runtimeState !== 'healthy' ||
      instance.packageDigest !== catalog.packageDigest ||
      packageRecord?.pluginId !== kimiAdapter.pluginId ||
      packageRecord.packageDigest !== catalog.packageDigest ||
      source?.kind !== 'catalog' ||
      source.catalogId !== catalog.catalogId ||
      source.packageName !== catalog.packageName ||
      !matchesOfficialKimiSource(source, instance.packageDigest)
    )
      return;
    const declaration = runtime.agentAdapterV1(instance.pluginInstanceId, instance.packageDigest);
    const lifetime = runtime.operationActivationSignal(instance.pluginInstanceId);
    if (
      declaration?.id === kimiAdapter.contributionId &&
      declaration.operations.includes('quota') &&
      lifetime &&
      !lifetime.aborted
    )
      return { instance, lifetime };
  }

  return async (
    ref: { pluginId: string; contributionId: string },
    {
      catalog,
      account,
    }: {
      catalog: { catalogId: string; packageName: string; packageDigest: string };
      account: { projectRoot: string; accountRef: string; accountRevision: string; credentialVersion: string };
    },
  ) => {
    if (ref.pluginId !== kimiAdapter.pluginId || ref.contributionId !== kimiAdapter.contributionId)
      throw new Error('kimi_quota_adapter_unavailable');
    const admitted = await active(catalog);
    if (!admitted) throw new Error('kimi_quota_adapter_unavailable');
    const { instance, lifetime } = admitted;
    const assertCurrent = async () => {
      const current = await active(catalog);
      if (
        current?.lifetime !== lifetime ||
        current.instance.lifecycleRevision !== instance.lifecycleRevision ||
        current.instance.pluginInstanceId !== instance.pluginInstanceId
      )
        throw new Error('kimi_quota_adapter_unavailable');
    };
    const readOwner = () => {
      const owner = resolveKimiQuotaExecutionOwner(account.projectRoot, account.accountRef);
      if (
        owner?.snapshot.credentialVersion !== account.credentialVersion ||
        owner.snapshot.accountRevision !== account.accountRevision
      )
        throw new Error('kimi_quota_credential_changed');
      return owner;
    };
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    let consumed = false;
    const cancelled = new Promise<never>((_, reject) => {
      subscription = addAbortListener(signal, () => reject(signal.reason));
    });
    const response = await Promise.race([
      runtime.invoke(
        instance.pluginInstanceId,
        'quota',
        {},
        {
          signal,
          nativeRuntime: {
            terminal: {
              async capture({ submit }, callerSignal) {
                if (consumed || submit !== '/usage') throw new Error('kimi_quota_terminal_command_denied');
                consumed = true;
                const operation = AbortSignal.any([signal, callerSignal]);
                operation.throwIfAborted();
                await assertCurrent();
                const { launchEnv } = readOwner();
                const command = resolveCliCommand('kimi');
                if (!command) throw new Error('kimi_quota_terminal_unavailable');
                const result = await capture({
                  command,
                  args: [],
                  cwd: account.projectRoot,
                  env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...launchEnv },
                  submit,
                  startAfterMs: 4_500,
                  settleAfterMs: 2_500,
                  signal: operation,
                });
                operation.throwIfAborted();
                readOwner();
                await assertCurrent();
                return result;
              },
            },
          },
        },
      ),
      cancelled,
    ]).finally(() => subscription?.[Symbol.dispose]());
    signal.throwIfAborted();
    await assertCurrent();
    readOwner();
    const parsed = parseAgentAdapterQuota(response);
    if (!consumed || !parsed.success) throw new Error('kimi_quota_reading_unavailable');
    return {
      observation: parsed.data,
      binding: {
        ref: 'plugin:official.agent-kimi/kimi',
        pluginId: instance.pluginId,
        contributionId: ref.contributionId,
        pluginInstanceId: instance.pluginInstanceId,
        packageDigest: instance.packageDigest,
        lifecycleRevision: instance.lifecycleRevision,
      },
    };
  };
}
