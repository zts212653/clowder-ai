import type { AgentAccessModelCatalog } from '@clowder-ai/agent-contract';
import {
  type CatalogSource,
  type CatalogTarget,
  catalogSource,
  readAcpModelCatalog,
} from '../../../../routes/runtime-catalog-probe.js';
import type { createAgentAdapterV2Access } from './agent-adapter-access.js';

const acpCatalogGeneration = 'host:acp-catalog:1';

export function createRuntimeModelCatalog(
  adapter: Pick<ReturnType<typeof createAgentAdapterV2Access>, 'catalog' | 'catalogGeneration' | 'defaultCatalog'>,
) {
  const resolveCatalog = (source: Exclude<CatalogSource, 'acp'>) =>
    'clientId' in source
      ? adapter.defaultCatalog(source.clientId, source.configurationOnly)
      : { pluginId: source.pluginId, contributionId: source.contributionId };
  return {
    async modelCatalogGeneration(source: CatalogSource, cwd?: string) {
      if (source === 'acp') return acpCatalogGeneration;
      const ref = await resolveCatalog(source);
      if (ref) return adapter.catalogGeneration(ref, cwd, source.configurationOnly);
    },
    async discoverModelCatalog(target: CatalogTarget): Promise<AgentAccessModelCatalog | undefined> {
      const source = catalogSource(target);
      if (!source) return;
      if (source === 'acp') {
        if (target.generation && target.generation !== acpCatalogGeneration) return;
        return readAcpModelCatalog(target);
      }
      const ref = await resolveCatalog(source);
      if (!ref) return;
      const generation = await adapter.catalogGeneration(ref, target.cwd, source.configurationOnly);
      if (!generation || (target.generation && target.generation !== generation)) return;
      const result = await adapter.catalog(ref, {
        cwd: target.cwd,
        command: target.command,
        model: target.model,
        generation,
      });
      if ((await adapter.catalogGeneration(ref, target.cwd, source.configurationOnly)) !== generation)
        throw new Error('session_implementation_unavailable');
      return result;
    },
  };
}
