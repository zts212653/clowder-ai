import type { PluginPackageProvenance } from '../host-inventory/types.js';

export const kimiAdapter = { pluginId: 'official.agent-kimi', contributionId: 'kimi' } as const;
export const kimiAdapterRef = `plugin:${kimiAdapter.pluginId}/${kimiAdapter.contributionId}` as const;
const kimiPackageName = '@clowder-ai/agent-kimi';
const approvedKimiArchives = new Set([
  'sha512-BGvOPCPp/ecLP5CyWF8iIarXWk9XTigi+2Ox4m17z2VX5STuQ/x4w7+X1/rRB4lHRoqcArjeIe0LN+M4hmaywg==',
  'sha512-CrAXkXE/aGzFsPKwKeiFtAXU5otQytJfbzTXveMBMrmceuhUHmpNQNbfnPGscgAINdsTlicroCBtSJSfrqm6Ug==',
]);

export function matchesOfficialKimiSource(source: PluginPackageProvenance | undefined, digest: string) {
  return (
    source?.packageName === kimiPackageName &&
    ((source.kind === 'catalog' && source.catalogId === kimiAdapter.pluginId) ||
      (source.kind === 'local-archive' && approvedKimiArchives.has(digest)))
  );
}
