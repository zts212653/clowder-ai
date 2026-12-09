import { type PluginManifest, validateManifest } from '@clowder-ai/plugin-contract';
import bundledAgentInputs from './bundled-agent-archive-inputs.json' with { type: 'json' };

export interface BundledPluginDefinition {
  readonly catalogId: string;
  readonly manifest: PluginManifest;
  readonly agentProvider?: unknown;
  readonly files?: readonly string[];
  readonly prebuilt?: { readonly sha256: string };
}

interface BundledAgentArchiveInput {
  readonly pluginId: string;
  readonly packageName: string;
  readonly version: string;
  readonly sha256: string;
  readonly manifest: unknown;
  readonly adapterDeclaration: {
    readonly protocolVersion: number;
    readonly adapters: readonly {
      readonly id: string;
      readonly clientId: string;
      readonly carriers: readonly string[];
      readonly sessionIdPattern?: string;
      readonly legacyRefs?: readonly string[];
      readonly implicitBinding?: boolean;
      readonly legacyAcp?: unknown;
      readonly nativeControls?: { readonly source: string };
      readonly catalogProbe?: unknown;
      readonly catalogConfigInputs?: readonly { readonly path: string; readonly projection?: unknown }[];
      readonly launchPlan?: readonly {
        readonly id: string;
        readonly action: string;
        readonly executable: { readonly source: string; readonly nativeInput?: unknown };
        readonly requiresNativeProfile?: boolean;
      }[];
      readonly capabilities?: Readonly<Record<string, unknown>>;
    }[];
  };
}

const agentInputs: readonly BundledAgentArchiveInput[] = bundledAgentInputs.packages;

/** The tracked producer receipt is checked against the exact package bytes by the build. */
export const BUNDLED_AGENT_DEFINITIONS = agentInputs.map((input) => {
  if (input.adapterDeclaration.protocolVersion !== 2)
    throw new TypeError(`Bundled Agent archive ${input.pluginId} has an invalid adapter protocol`);
  const result = validateManifest(input.manifest);
  if (!result.valid || result.manifest.pluginId !== input.pluginId || result.manifest.version !== input.version)
    throw new TypeError(`Bundled Agent archive ${input.pluginId} has an invalid manifest identity`);
  return {
    catalogId: input.pluginId,
    manifest: result.manifest,
    prebuilt: { sha256: input.sha256 },
    producer: input,
  };
});

export const BUNDLED_AGENT_BINDINGS = BUNDLED_AGENT_DEFINITIONS.map(({ manifest, producer }) => ({
  pluginId: manifest.pluginId,
  contributions: producer.adapterDeclaration.adapters,
}));

/** A distribution selects packages here; generic admission never selects client names. */
export const BUNDLED_PLUGIN_DEFINITIONS: readonly BundledPluginDefinition[] = BUNDLED_AGENT_DEFINITIONS;
