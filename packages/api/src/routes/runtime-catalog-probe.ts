import { applySessionConfiguration } from '../domains/cats/services/agents/providers/acp/session-configuration.js';
import { catalogRpc } from './runtime-catalog-rpc.js';
import { probeCodexCatalog } from './runtime-codex-discovery.js';
import { acpChoices, acpOption, parseAcpCatalog, type RuntimeModelCatalog, record } from './runtime-model-catalog.js';

export interface CatalogTarget {
  kind: 'codex' | 'claude' | 'acp';
  adapterRef?: { pluginId: string; contributionId: string };
  catalogClient?: string;
  command?: string;
  args: string[];
  cwd: string;
  model?: string;
  env?: Record<string, string>;
  generation?: string;
}

export type CatalogSource =
  | 'acp'
  | ((NonNullable<CatalogTarget['adapterRef']> | { clientId: string }) & { configurationOnly?: true });

export function catalogSource(target: CatalogTarget): CatalogSource | undefined {
  const adapter = target.adapterRef ?? (target.catalogClient ? { clientId: target.catalogClient } : undefined);
  if (adapter) return target.command ? adapter : { ...adapter, configurationOnly: true };
  if (target.kind === 'acp' && target.command) return 'acp';
}
export const uncachedCatalogGenerationPrefix = 'uncached:';

/** Fixture entry point for the native catalog without constructing a plugin inventory. */
export async function probeRuntimeCatalog(
  target: CatalogTarget & { kind: 'codex' | 'acp'; command: string },
): Promise<RuntimeModelCatalog> {
  return target.kind === 'codex'
    ? probeCodexCatalog(target.command, target.args, target.cwd)
    : readAcpModelCatalog(target);
}

export async function readAcpModelCatalog(target: CatalogTarget): Promise<RuntimeModelCatalog> {
  if (!target.command) throw new Error('catalog_command_unavailable');
  const probe = prepareAcpModelCatalogProbe({ ...target, command: target.command });
  try {
    const initial = await probe.describe();
    let selected = initial;
    if (target.model) {
      const descriptor = acpOption(initial, 'model');
      if (!descriptor || !acpChoices(descriptor.options).some((item) => item.value === target.model)) {
        return { ...parseAcpCatalog(initial, initial), effortOptions: undefined, message: 'custom_model' };
      }
      if (descriptor.currentValue !== target.model) selected = await probe.select(target.model);
    }
    return parseAcpCatalog(selected, initial);
  } finally {
    await probe.close();
  }
}

/** One disposable ACP session; only model/effort metadata leaves the Host. */
function prepareAcpModelCatalogProbe(target: CatalogTarget & { command: string }) {
  let rpc: ReturnType<typeof catalogRpc> | undefined;
  let session: { sessionId: string; configOptions?: unknown } | undefined;
  const configuration = (value: unknown) => ({
    configOptions: [acpOption(value, 'model'), acpOption(value, 'thought_level')].filter(Boolean),
  });
  return {
    async describe() {
      if (rpc) throw new Error('catalog_request_not_approved');
      rpc = catalogRpc(target.command, target.args, target.cwd, undefined, target.env);
      await rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'clowder-model-picker', version: '1.0.0' },
      });
      const result = record(await rpc.request('session/new', { cwd: target.cwd, mcpServers: [] }));
      if (typeof result.sessionId !== 'string') throw new Error('ACP 模型探测缺少会话标识');
      session = { ...configuration(result), sessionId: result.sessionId };
      return configuration(result);
    },
    async select(model: string) {
      const connection = rpc;
      if (!connection || !session || model !== target.model) throw new Error('catalog_request_not_approved');
      return configuration(
        await applySessionConfiguration(
          {
            setSessionConfigOption: (sessionId, configId, value) =>
              connection.request('session/set_config_option', { sessionId, configId, value }),
          },
          session,
          { model },
        ),
      );
    },
    async close() {
      await rpc?.close();
    },
  };
}
