import { type PluginManifest, validateManifest } from '@clowder-ai/plugin-contract';
import { desktopWindowContribution } from './admission.js';
import { companionContractModules } from './companion-contract-modules.js';
import { COMPANION_ARCHIVE_CONTRACTS, type CompanionContract } from './published-companion-v2.js';

/** The published manifest schema and the exact bridge literal each presentation-era contract line delivers. */
const PUBLISHED_BRIDGE_VERSIONS: Partial<Record<CompanionContract, string>> = {
  '0.1.0-beta.27': '1.4.0',
  '0.1.0-beta.28': '1.5.0',
  '0.1.0-beta.29': '1.6.0',
  '0.3.3-candidate.0': '1.7.0',
};

/** The package manifest as the contract reads it; a plugin's console is its console/pdl.yaml, not the manifest.
 * Existing companion bridge admission and exact archive SRI verification stay unchanged.
 */
export function validateHostPluginManifest(value: unknown): ReturnType<typeof validateManifest> {
  return validateBaseManifest(value);
}

function validateBaseManifest(value: unknown): ReturnType<typeof validateManifest> {
  let legacy = validateManifest(value);
  const version = value && typeof value === 'object' && 'version' in value ? value.version : undefined;
  // This Host supports up to bridge 1.7.0. The shared schema also describes livingBody in 1.8.0.
  // Keep the published reader for pinned 1.7.0 releases and the generic reader for local 1.7.0 builds.
  if (legacy.valid) {
    const bridgeVersion = legacy.manifest.contributions
      ?.filter((c) => c.type === 'desktop-window')
      .find(
        (c) =>
          c.bridgeVersion === '1.8.0' ||
          (c.bridgeVersion === '1.7.0' && COMPANION_ARCHIVE_CONTRACTS.some((row) => row.version === version)),
      )?.bridgeVersion;
    if (!bridgeVersion) return legacy;
    legacy = {
      valid: false,
      errors: [
        {
          instancePath: '/contributions',
          schemaPath: '#/desktop-window/bridgeVersion',
          keyword: 'enum',
          message:
            bridgeVersion === '1.8.0'
              ? 'Bridge 1.8.0 is not supported by this Host'
              : 'Bridge 1.7.0 requires a pinned companion release',
        },
      ],
    };
  }
  const release = COMPANION_ARCHIVE_CONTRACTS.find(
    (row) => row.version === version && PUBLISHED_BRIDGE_VERSIONS[row.contract] !== undefined,
  );
  if (!release) return legacy;
  const published = companionContractModules[release.contract]().validateManifest(value);
  if (!published.valid) return legacy;
  const candidate = published.manifest as PluginManifest;
  if (candidate.pluginId !== 'official.companion' || candidate.version !== release.version) return legacy;
  // The Host's old structural type differs only at bridgeVersion here. Do not
  // rewrite manifest bytes or infer archive authority from schema compatibility.
  const body = desktopWindowContribution(candidate);
  if (!body || String(body.bridgeVersion) !== PUBLISHED_BRIDGE_VERSIONS[release.contract]) return legacy;
  return { valid: true, manifest: candidate, errors: [] };
}
