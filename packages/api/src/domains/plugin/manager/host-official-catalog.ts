import { validatePluginCatalog } from '@clowder-ai/plugin-contract';
import { isManifestContractSupported, PLUGIN_MANIFEST_CONTRACT_RANGE } from '../host-inventory/contract-policy.js';
import { OFFICIAL_BUNDLED_CATALOG_ENTRIES } from '../official-catalog.js';
import fallbackTaxonomy from '../official-catalog-taxonomy-fallback.json' with { type: 'json' };
import {
  loadMachinePluginCatalog,
  MachineOfficialPluginCatalog,
  OFFICIAL_PLUGIN_CATALOG_URL,
} from './machine-catalog-provider.js';

// Published overlays, newest first. A later Host can keep using a compatible channel.
const contractVersion = ['0.4.0-candidate.3'].find((version) =>
  isManifestContractSupported(version, PLUGIN_MANIFEST_CONTRACT_RANGE),
);

export function createHostOfficialPluginCatalog(
  loadCatalog?: () => Promise<unknown>,
  loadTaxonomy?: () => Promise<unknown>,
  signal?: AbortSignal,
  loadOverlay?: () => Promise<unknown>,
): MachineOfficialPluginCatalog {
  const contractOverlay =
    contractVersion && (loadOverlay || !loadCatalog)
      ? {
          contractVersion,
          load:
            loadOverlay ??
            (() =>
              loadMachinePluginCatalog(
                new URL(`host-contracts/${contractVersion}.json`, OFFICIAL_PLUGIN_CATALOG_URL).href,
              )),
        }
      : undefined;
  return new MachineOfficialPluginCatalog({
    loadCatalog: loadCatalog ?? (() => loadMachinePluginCatalog(OFFICIAL_PLUGIN_CATALOG_URL, { signal })),
    loadTaxonomy:
      loadTaxonomy ??
      (() => loadMachinePluginCatalog(new URL('taxonomy.json', OFFICIAL_PLUGIN_CATALOG_URL).href, { signal })),
    fallbackTaxonomy,
    contractOverlay,
    validateCatalog: validatePluginCatalog,
    bundledEntries: OFFICIAL_BUNDLED_CATALOG_ENTRIES,
    registryUpgradeIds: OFFICIAL_BUNDLED_CATALOG_ENTRIES.map(({ pluginId }) => pluginId),
  });
}
