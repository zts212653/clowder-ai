import { validatePluginCatalog } from '@clowder-ai/plugin-contract';

import { OFFICIAL_BUNDLED_CATALOG_ENTRIES } from '../official-catalog.js';
import {
  loadMachinePluginCatalog,
  MachineOfficialPluginCatalog,
  OFFICIAL_PLUGIN_CATALOG_URL,
} from './machine-catalog-provider.js';

export function createHostOfficialPluginCatalog(
  loadCatalog?: () => Promise<unknown>,
  loadTaxonomy?: () => Promise<unknown>,
  signal?: AbortSignal,
): MachineOfficialPluginCatalog {
  return new MachineOfficialPluginCatalog({
    loadCatalog: loadCatalog ?? (() => loadMachinePluginCatalog(OFFICIAL_PLUGIN_CATALOG_URL, { signal })),
    loadTaxonomy:
      loadTaxonomy ??
      (() => loadMachinePluginCatalog(new URL('taxonomy.json', OFFICIAL_PLUGIN_CATALOG_URL).href, { signal })),
    validateCatalog: validatePluginCatalog,
    bundledEntries: OFFICIAL_BUNDLED_CATALOG_ENTRIES,
    registryUpgradeIds: OFFICIAL_BUNDLED_CATALOG_ENTRIES.map(({ pluginId }) => pluginId),
  });
}
