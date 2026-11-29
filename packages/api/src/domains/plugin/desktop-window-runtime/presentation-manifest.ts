import { type PluginManifest, validateManifest } from '@clowder-ai/plugin-contract';
import { validateManifest as validateDeskManifest } from '@clowder-ai/plugin-contract-033c0';
import { validateManifest as validateLivingBodyManifest } from '@clowder-ai/plugin-contract-033c3';
import { validateManifest as validatePresentationManifest } from '@clowder-ai/plugin-contract-beta27';
import { validateManifest as validateLetterManifest } from '@clowder-ai/plugin-contract-beta28';
import { validateManifest as validateAppAssistManifest } from '@clowder-ai/plugin-contract-beta29';
import { desktopWindowContribution } from './admission.js';
import { COMPANION_ARCHIVE_CONTRACTS, type CompanionContract } from './published-companion-v2.js';

type PublishedManifestReader = (value: unknown) => { valid: boolean; manifest?: unknown };

/** The published manifest schema and the exact bridge literal each presentation-era contract line delivers. */
const PUBLISHED_MANIFESTS: Partial<
  Record<CompanionContract, { readonly validate: PublishedManifestReader; readonly bridgeVersion: string }>
> = {
  '0.1.0-beta.27': { validate: validatePresentationManifest, bridgeVersion: '1.4.0' },
  '0.1.0-beta.28': { validate: validateLetterManifest, bridgeVersion: '1.5.0' },
  '0.1.0-beta.29': { validate: validateAppAssistManifest, bridgeVersion: '1.6.0' },
  '0.3.3-candidate.0': { validate: validateDeskManifest, bridgeVersion: '1.7.0' },
  '0.3.3-candidate.3': { validate: validateLivingBodyManifest, bridgeVersion: '1.8.0' },
  '0.4.0-candidate.0': { validate: validateManifest, bridgeVersion: '1.8.0' },
};
/** Bridge literals that only a pinned companion release may carry, never the generic manifest ABI. */
const PINNED_BRIDGES = new Set(['1.7.0', '1.8.0']);

/** Keep the generic manifest ABI unchanged; admit only the delivered companion's
 * new bridge literal. Installation and runtime still authenticate its exact SRI.
 */
export function validateHostPluginManifest(value: unknown): ReturnType<typeof validateManifest> {
  let legacy = validateManifest(value);
  // A newer general schema must not widen the Host's pinned desktop bridge ABI.
  if (legacy.valid) {
    const pinned = legacy.manifest.contributions
      ?.map((c) => (c.type === 'desktop-window' ? String(c.bridgeVersion) : undefined))
      .find((bridge) => bridge !== undefined && PINNED_BRIDGES.has(bridge));
    if (!pinned) return legacy;
    legacy = {
      valid: false,
      errors: [
        {
          instancePath: '/contributions',
          schemaPath: '#/desktop-window/bridgeVersion',
          keyword: 'enum',
          message: `Bridge ${pinned} requires a pinned companion release`,
        },
      ],
    };
  }
  const version = value && typeof value === 'object' && 'version' in value ? value.version : undefined;
  const release = COMPANION_ARCHIVE_CONTRACTS.find(
    (row) => row.version === version && PUBLISHED_MANIFESTS[row.contract] !== undefined,
  );
  const reader = release && PUBLISHED_MANIFESTS[release.contract];
  if (!release || !reader) return legacy;
  const published = reader.validate(value);
  const candidate = published.manifest as PluginManifest | undefined;
  if (
    !published.valid ||
    !candidate ||
    candidate.pluginId !== 'official.companion' ||
    candidate.version !== release.version
  )
    return legacy;
  // The Host's old structural type differs only at bridgeVersion here (and, from 1.8.0, the optional
  // living `body` entry). Do not rewrite manifest bytes or infer archive authority from schema compatibility.
  const contribution = desktopWindowContribution(candidate);
  if (!contribution || String(contribution.bridgeVersion) !== reader.bridgeVersion) return legacy;
  return { valid: true, manifest: candidate, errors: [] };
}
