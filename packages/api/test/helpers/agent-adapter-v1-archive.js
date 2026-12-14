import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/index.js';

export async function setupAgentAdapterV1Archive(t, agentSessionImplementations, resolveAgentAdapterV1Grant) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'agent-adapter-v1-archive-'));
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    agentSessionImplementations,
    resolveAgentAdapterV1Grant,
    messageStore: new MessageStore(),
    contract: { manifestContractRange: '0.4.0-candidate.0', validateManifest },
  });
  t.after(() => runtime.shutdown('agent-adapter-v1-archive-fixture'));
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: [],
    catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
  });
  return { runtime, manager };
}
