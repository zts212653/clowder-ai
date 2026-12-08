import type { AgentAccessModelCatalog } from '@clowder-ai/agent-contract';
import {
  type CatalogSource,
  type CatalogTarget,
  readAcpModelCatalog,
} from '../../../../routes/runtime-catalog-probe.js';
import { claudeV2CatalogRef } from '../agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { codexAdapter } from '../agent-adapter-official-clients.js';
import type { createAgentAdapterV2Access, Ref } from './agent-adapter-access.js';

const acpCatalogGeneration = 'host:acp-catalog:1';
const adapters = {
  claude: claudeV2CatalogRef,
  codex: { pluginId: codexAdapter.pluginId, contributionId: codexAdapter.contributionId },
} satisfies Record<Exclude<CatalogTarget['kind'], 'acp'>, Ref>;

export function createRuntimeModelCatalog(
  adapter: Pick<ReturnType<typeof createAgentAdapterV2Access>, 'catalog' | 'catalogGeneration'>,
) {
  return {
    async modelCatalogGeneration(source: CatalogSource, cwd?: string) {
      if (typeof source !== 'string') return adapter.catalogGeneration(source, cwd);
      return source === 'acp' ? acpCatalogGeneration : adapter.catalogGeneration(adapters[source], cwd);
    },
    async discoverModelCatalog(target: CatalogTarget): Promise<AgentAccessModelCatalog | undefined> {
      const ref = target.adapterRef ?? (target.kind === 'acp' ? undefined : adapters[target.kind]);
      if (!ref) {
        if (target.generation && target.generation !== acpCatalogGeneration) return;
        return readAcpModelCatalog(target);
      }
      const generation = await adapter.catalogGeneration(ref, target.cwd);
      if (!generation || (target.generation && target.generation !== generation)) return;
      const result = await adapter.catalog(ref, {
        cwd: target.cwd,
        command: target.command,
        model: target.model,
        generation,
      });
      if ((await adapter.catalogGeneration(ref, target.cwd)) !== generation)
        throw new Error('session_implementation_unavailable');
      return result;
    },
  };
}
