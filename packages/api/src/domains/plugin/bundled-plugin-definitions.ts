import { type PluginManifest, validateManifest } from '@clowder-ai/plugin-contract';
import bundledAgentInputs from './bundled-agent-archive-inputs.json' with { type: 'json' };
import bundledFeatureInputs from './bundled-feature-archive-inputs.json' with { type: 'json' };

export interface BundledPluginDefinition {
  readonly catalogId: string;
  readonly manifest: PluginManifest;
  readonly agentProvider?: unknown;
  readonly files?: readonly string[];
  readonly prebuilt?: { readonly sha256: string; readonly size?: number; readonly sri?: string };
}

interface BundledAgentArchiveInput {
  readonly pluginId: string;
  readonly packageName: string;
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
  readonly sri: string;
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
    prebuilt: { sha256: input.sha256, size: input.size, sri: input.sri },
    producer: input,
  };
});

interface BundledFeatureArchiveInput {
  readonly pluginId: string;
  readonly packageName: string;
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
  readonly sri: string;
  readonly manifest: unknown;
  readonly target?: { readonly platform: string; readonly arch: string };
}

const featureInputs: readonly BundledFeatureArchiveInput[] = bundledFeatureInputs.packages;

export const BUNDLED_FEATURE_DEFINITIONS = featureInputs.map((input) => {
  const result = validateManifest(input.manifest);
  if (!result.valid || result.manifest.pluginId !== input.pluginId || result.manifest.version !== input.version)
    throw new TypeError(`Bundled feature archive ${input.pluginId} has an invalid manifest identity`);
  return {
    catalogId: input.pluginId,
    manifest: result.manifest,
    prebuilt: { sha256: input.sha256, size: input.size, sri: input.sri },
    producer: input,
  };
});

export const BUNDLED_AGENT_BINDINGS = BUNDLED_AGENT_DEFINITIONS.map(({ manifest, producer }) => ({
  pluginId: manifest.pluginId,
  contributions: producer.adapterDeclaration.adapters,
}));

/** A distribution selects packages here; generic admission never selects client names. */
export const BUNDLED_PLUGIN_DEFINITIONS = [...BUNDLED_AGENT_DEFINITIONS, ...BUNDLED_FEATURE_DEFINITIONS];

export const PLATFORM_BUNDLED_PLUGIN_DEFINITIONS = [
  ...BUNDLED_AGENT_DEFINITIONS,
  ...BUNDLED_FEATURE_DEFINITIONS.filter(
    ({ producer: { target } }) =>
      target === undefined || (target.platform === process.platform && target.arch === process.arch),
  ),
];
