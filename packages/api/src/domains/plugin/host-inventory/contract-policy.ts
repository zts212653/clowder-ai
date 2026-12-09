import { createRequire } from 'node:module';
import { validateHostPluginManifest } from '../desktop-window-runtime/presentation-manifest.js';

/** Exact npm package consumed by this Host build. */
export const PLUGIN_CONTRACT_PACKAGE_VERSION = '0.4.0-candidate.13' as const;
/** Baseline manifest protocol; independent of the SDK and contract npm package releases. */
export const PLUGIN_CONTRACT_VERSION = '0.1.0' as const;
/** Highest manifest protocol implemented by this Host, including declared lifecycle hooks. */
export const PLUGIN_MANIFEST_CONTRACT_MAX_VERSION = '0.4.0-candidate.3' as const;
/**
 * The earliest supported historical protocol through the version this Host implements.
 * Advancing the package alone never rewrites a plugin's declared requirement.
 * A breaking protocol change must explicitly narrow this compatibility range.
 */
export const PLUGIN_MANIFEST_CONTRACT_RANGE = `>=0.1.0-beta.13 <=${PLUGIN_MANIFEST_CONTRACT_MAX_VERSION}`;

// This is the API's direct locked dependency, not an npm-internal or hoisted copy.
const semver = createRequire(import.meta.url)('semver') as {
  satisfies(version: string, range: string, options: { includePrerelease: boolean }): boolean;
};

export function isManifestContractSupported(version: string, range: string): boolean {
  // Historical beta declarations are part of the supported protocol interval.
  // They still have to satisfy both bounds; future prereleases are not enabled globally.
  return semver.satisfies(version, range, { includePrerelease: true });
}

export const DEFAULT_PLUGIN_CONTRACT_RUNTIME = {
  manifestContractRange: PLUGIN_MANIFEST_CONTRACT_RANGE,
  validateManifest: validateHostPluginManifest,
};
