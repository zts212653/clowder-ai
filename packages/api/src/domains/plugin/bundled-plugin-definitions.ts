import type { PluginManifest } from '@clowder-ai/plugin-contract';

export interface BundledPluginDefinition {
  readonly catalogId: string;
  readonly manifest: PluginManifest;
  readonly agentProvider?: unknown;
  readonly files?: readonly string[];
  readonly prebuilt?: { readonly sha256: string };
}

/** A distribution selects packages here; generic admission never selects client names. This Host ships none. */
export const BUNDLED_PLUGIN_DEFINITIONS: readonly BundledPluginDefinition[] = [];
